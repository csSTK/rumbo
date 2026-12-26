import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { TripPage } from './TripPage'
import { TripMapProvider, type TripMapData } from './TripMapContext'
import { LAZY_CHUNK_TIMEOUT, LOCAL_WRITE_TIMEOUT } from '../../test/waits'
// Tests with a scoped wait get a per-test budget of twice the largest wait (Vitest's default cap is 5 s), so the wait's own error surfaces.
import { writePlanView } from './itinerary/planView'
import { seedItinerary, type SeedDay, type SeedStop } from './testSeed'

vi.mock('maplibre-gl', async () => (await import('../../test/maplibre-mock')).maplibreMock)
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
  useNavigate: () => vi.fn(),
}))

const T = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: T, title: 'Portugal', start_date: null, end_date: null, travel_style: 'road_trip', vehicle_profile: null,
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null,
  cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW,
}
const stop = (id: string, name: string, lng: number, position: number): SeedStop => ({
  id, position, place_id: `p-${id}`, place: { id: `p-${id}`, name, longitude: lng, latitude: 38, country_code: 'PT' },
  kind: 'sight', planned_arrival: null, planned_departure: null, duration_minutes: null, notes: null, source: 'manual', version: 1,
})
const day = (id: string, position: number, stay: string, stops: SeedStop[]): SeedDay =>
  ({ id, trip_id: T, position, title: null, notes: null, overnight_stop_id: null, stay_id: stay, version: 1, stops }) as SeedDay
const place = (id: string, name: string, lng: number) => ({
  id, version: 1, deleted_at: null, name, longitude: lng, latitude: 38, address: null, country_code: 'PT', timezone: null, category: 'city',
})
const stayRow = (id: string, place_id: string, position: number) => ({ id, version: 1, trip_id: T, place_id, position, nights: 1, notes: null, deleted_at: null })

/** IntersectionObserver stand-in: tests decide which observed elements are in view. */
class FakeObserver {
  static all: FakeObserver[] = []
  static inView = new Set<Element>()
  observed = new Set<Element>()
  constructor(
    private callback: (entries: Partial<IntersectionObserverEntry>[]) => void,
    public options: IntersectionObserverInit = {},
  ) {
    FakeObserver.all.push(this)
  }
  // Like a real observer, a newly observed element reports its current visibility at once; the page may
  // recreate the observer while stays and days load from the local store.
  observe(el: Element) {
    this.observed.add(el)
    if (FakeObserver.inView.has(el)) queueMicrotask(() => this.observed.has(el) && this.report(el, true))
  }
  unobserve(el: Element) { this.observed.delete(el) }
  disconnect() { this.observed.clear() }
  takeRecords() { return [] }
  report(target: Element, isIntersecting: boolean) { this.callback([{ target, isIntersecting }]) }
}
/** Waits until the page has registered its observer for the sections (an effect after render). */
const observedBy = (...els: Element[]) =>
  vi.waitFor(() => els.forEach((el) => expect(FakeObserver.all.some((o) => o.observed.has(el))).toBe(true)), { timeout: LOCAL_WRITE_TIMEOUT })
function scrollInto(el: Element, visible = true) {
  if (visible) FakeObserver.inView.add(el)
  else FakeObserver.inView.delete(el)
  act(() => FakeObserver.all.filter((o) => o.observed.has(el)).forEach((o) => o.report(el, visible)))
}

const publish = vi.fn<(data: TripMapData | null) => void>()
const last = () => publish.mock.calls.filter((c) => c[0] !== null).at(-1)![0]!
const stopNames = () => last().markers.filter((m) => !m.stay && !m.lodging).map((m) => m.name).sort()

beforeEach(async () => {
  FakeObserver.all = []
  FakeObserver.inView = new Set()
  publish.mockClear()
  vi.stubGlobal('IntersectionObserver', FakeObserver)
  // These tests are about the day rows of a stay; the Cities view folds them.
  writePlanView(T, 'days')
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ code: 'nf', message: 'x' }, { status: 404 }))))
  await seedItinerary(trip, 'owner', [day('d1', 0, 'A', [stop('s1', 'Belem', -9.2, 0)]), day('d2', 1, 'B', [stop('s2', 'Porto Ribeira', -8.6, 0)])])
  await db.places.bulkPut([place('p-lisbon', 'Lisbon', -9.1), place('p-porto', 'Porto', -8.6)] as never[])
  await db.stays.bulkPut([stayRow('A', 'p-lisbon', 0), stayRow('B', 'p-porto', 1)] as never[])
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TripMapProvider value={{ publish }}>
        <TripPage tripId={T} overview />
      </TripMapProvider>
    </QueryClientProvider>,
  )
})
afterEach(() => {
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('the map follows the itinerary', () => {
  it('shows the whole trip while no day is open', async () => {
    await screen.findByRole('group', { name: 'Stay Porto' }, { timeout: LAZY_CHUNK_TIMEOUT })
    await vi.waitFor(() => expect(stopNames()).toEqual(['Belem', 'Porto Ribeira']), { timeout: 5000 })
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('frames the stops of the opened day and returns to the whole trip when it closes', async () => {
    await userEvent.click(await screen.findByRole('button', { name: 'Day 2' }, { timeout: LAZY_CHUNK_TIMEOUT }))
    await vi.waitFor(() => expect(stopNames()).toEqual(['Porto Ribeira']))
    await userEvent.click(screen.getByRole('button', { name: 'Day 2' }))
    await vi.waitFor(() => expect(stopNames()).toEqual(['Belem', 'Porto Ribeira']))
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('highlights the stay whose section scrolled into view and follows the next one', async () => {
    const lisbon = await screen.findByRole('group', { name: 'Stay Lisbon' }, { timeout: LAZY_CHUNK_TIMEOUT })
    const porto = screen.getByRole('group', { name: 'Stay Porto' })
    expect(last().markers.some((m) => m.active)).toBe(false)
    await observedBy(lisbon, porto)
    scrollInto(porto)
    await vi.waitFor(() => expect(last().markers.filter((m) => m.active).map((m) => m.id)).toEqual([`stay-B`]))
    scrollInto(lisbon)
    await vi.waitFor(() => expect(last().markers.filter((m) => m.active).map((m) => m.id)).toEqual([`stay-A`]))
    scrollInto(lisbon, false)
    scrollInto(porto, false)
    await vi.waitFor(() => expect(last().markers.some((m) => m.active)).toBe(false))
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('measures the in-view band against the sheet\'s scroll area, not the viewport', async () => {
    const lisbon = await screen.findByRole('group', { name: 'Stay Lisbon' }, { timeout: LAZY_CHUNK_TIMEOUT })
    // The observer is registered in an effect after the section renders (and again when stays and days
    // finish loading from the local store), so wait for it instead of reading it synchronously.
    const observer = await vi.waitFor(
      () => {
        const found = FakeObserver.all.find((o) => o.observed.has(lisbon))
        expect(found).toBeDefined()
        return found!
      },
      { timeout: LOCAL_WRITE_TIMEOUT },
    )
    const root = observer.options.root as HTMLElement
    expect(root).toBeInstanceOf(HTMLElement)
    expect(root).toHaveAttribute('data-scroll-root')
    expect(root).toContainElement(lisbon)
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('keeps every stay section observed once', async () => {
    await screen.findByRole('group', { name: 'Stay Porto' }, { timeout: LAZY_CHUNK_TIMEOUT })
    const observedLabels = () => {
      const observed = new Set(FakeObserver.all.flatMap((o) => [...o.observed]))
      return [...observed].map((e) => e.getAttribute('aria-label')).sort()
    }
    await vi.waitFor(() => expect(observedLabels()).toEqual(['Stay Lisbon', 'Stay Porto']), { timeout: LOCAL_WRITE_TIMEOUT })
    expect(within(screen.getByRole('group', { name: 'Stay Porto' })).getByRole('button', { name: 'Day 2' })).toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)
})
