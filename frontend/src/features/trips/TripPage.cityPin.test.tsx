import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { TripPage } from './TripPage'
import { TripMapProvider, type TripMapData } from './TripMapContext'
import { LAZY_CHUNK_TIMEOUT } from '../../test/waits'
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

const publish = vi.fn<(data: TripMapData | null) => void>()
const last = () => publish.mock.calls.filter((c) => c[0] !== null).at(-1)![0]!
const pin = (id: string) => last().markers.find((m) => m.id === id)!
const scrolled = vi.fn()

async function renderPage(props: { view?: 'map' } = {}) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TripMapProvider value={{ publish }}>
        <TripPage tripId={T} overview {...props} />
      </TripMapProvider>
    </QueryClientProvider>,
  )
  return screen.findByRole('group', { name: 'Stay Porto' }, { timeout: LAZY_CHUNK_TIMEOUT })
}

beforeEach(async () => {
  publish.mockClear()
  scrolled.mockClear()
  Element.prototype.scrollIntoView = function (this: Element) { scrolled(this) }
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ code: 'nf', message: 'x' }, { status: 404 }))))
  await seedItinerary(trip, 'owner', [
    day('d1', 0, 'A', [stop('s1', 'Belem', -9.2, 0)]),
    day('d2', 1, 'B', [stop('s2', 'Porto Ribeira', -8.5, 0)]),
  ])
  await db.places.bulkPut([place('p-lisbon', 'Lisbon', -9.1), place('p-porto', 'Porto', -8.6)] as never[])
  await db.stays.bulkPut([stayRow('A', 'p-lisbon', 0), stayRow('B', 'p-porto', 1)] as never[])
})
afterEach(() => {
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('a stay pin opens its city', () => {
  it('unfolds the city, brings its card into view and highlights its pin', async () => {
    const porto = await renderPage()
    await vi.waitFor(() => expect(pin('stay-B').onSelect).toBeTypeOf('function'))
    expect(porto).not.toHaveAttribute('data-open')
    act(() => pin('stay-B').onSelect!())
    await vi.waitFor(() => expect(screen.getByRole('group', { name: 'Stay Porto' })).toHaveAttribute('data-open'))
    expect(screen.getByRole('group', { name: 'Stay Lisbon' })).not.toHaveAttribute('data-open')
    await vi.waitFor(() => expect(scrolled).toHaveBeenCalledWith(screen.getByRole('group', { name: 'Stay Porto' })))
    expect(last().markers.filter((m) => m.active).map((m) => m.id)).toEqual(['stay-B'])
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('frames the open city, and the whole trip again once it is folded', async () => {
    const porto = await renderPage()
    await vi.waitFor(() => expect(pin('stay-B').onSelect).toBeTypeOf('function'))
    expect(last().focusBbox ?? null).toBeNull()
    act(() => pin('stay-B').onSelect!())
    await vi.waitFor(() => expect(last().focusBbox).toEqual([-8.6, 38, -8.5, 38]))
    await userEvent.click(within(screen.getByRole('group', { name: 'Stay Porto' })).getAllByRole('button')[0])
    await vi.waitFor(() => expect(screen.getByRole('group', { name: 'Stay Porto' })).not.toHaveAttribute('data-open'))
    expect(last().focusBbox ?? null).toBeNull()
    expect(porto).toBeDefined()
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('keeps the framing of an opened day instead of the city', async () => {
    await renderPage()
    await vi.waitFor(() => expect(pin('stay-B').onSelect).toBeTypeOf('function'))
    act(() => pin('stay-B').onSelect!())
    await userEvent.click(await screen.findByRole('button', { name: 'Day 2' }))
    await vi.waitFor(() => expect(last().focusBbox ?? null).toBeNull())
    expect(last().markers.filter((m) => !m.stay && !m.lodging).map((m) => m.name)).toEqual(['Porto Ribeira'])
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('rises from the peek to half when a pin is tapped', async () => {
    await renderPage({ view: 'map' })
    await vi.waitFor(() => expect(pin('stay-B').onSelect).toBeTypeOf('function'))
    expect(screen.getByRole('button', { name: 'Map' })).toHaveAttribute('aria-current', 'page')
    act(() => pin('stay-B').onSelect!())
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Plan' })).toHaveAttribute('aria-current', 'page'))
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('scrolls to the city in Day by day without changing the view', async () => {
    writePlanView(T, 'days')
    await renderPage()
    await vi.waitFor(() => expect(pin('stay-B').onSelect).toBeTypeOf('function'))
    act(() => pin('stay-B').onSelect!())
    await vi.waitFor(() => expect(scrolled).toHaveBeenCalledWith(screen.getByRole('group', { name: 'Stay Porto' })))
    expect(screen.getByRole('button', { name: 'Day by day' })).toHaveAttribute('aria-pressed', 'true')
    expect(last().focusBbox ?? null).toBeNull()
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('closes an open stop detail and opens the city of the tapped pin', async () => {
    await renderPage()
    await vi.waitFor(() => expect(pin('stay-A').onSelect).toBeTypeOf('function'))
    act(() => pin('stay-B').onSelect!())
    await userEvent.click(await screen.findByRole('button', { name: 'Day 2' }))
    await vi.waitFor(() => expect(document.querySelector('[data-stop-open]')).not.toBeNull())
    await userEvent.click(document.querySelector('[data-stop-open]')!)
    expect(await screen.findByRole('region', { name: 'Stop details' })).toBeInTheDocument()
    // The pin of the stop's own city: the day stays open, the detail goes.
    act(() => pin('stay-B').onSelect!())
    await vi.waitFor(() => expect(screen.queryByRole('region', { name: 'Stop details' })).not.toBeInTheDocument())
    expect(screen.getByRole('group', { name: 'Stay Porto' })).toHaveAttribute('data-open')
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('opens another city from its pin while a stop detail is open, and handles the request once', async () => {
    await renderPage()
    await vi.waitFor(() => expect(pin('stay-A').onSelect).toBeTypeOf('function'))
    act(() => pin('stay-B').onSelect!())
    await userEvent.click(await screen.findByRole('button', { name: 'Day 2' }))
    await vi.waitFor(() => expect(document.querySelector('[data-stop-open]')).not.toBeNull())
    await userEvent.click(document.querySelector('[data-stop-open]')!)
    expect(await screen.findByRole('region', { name: 'Stop details' })).toBeInTheDocument()
    scrolled.mockClear()
    act(() => pin('stay-A').onSelect!())
    await vi.waitFor(() => expect(screen.queryByRole('region', { name: 'Stop details' })).not.toBeInTheDocument())
    const lisbon = screen.getByRole('group', { name: 'Stay Lisbon' })
    await vi.waitFor(() => expect(lisbon).toHaveAttribute('data-open'))
    expect(screen.getByRole('group', { name: 'Stay Porto' })).not.toHaveAttribute('data-open')
    expect(screen.queryByRole('button', { name: 'Day 2' })).not.toBeInTheDocument()
    await vi.waitFor(() => expect(scrolled).toHaveBeenCalledWith(lisbon))
    // Handled once: folding Lisbon by hand keeps it folded.
    await userEvent.click(within(lisbon).getAllByRole('button')[0])
    await vi.waitFor(() => expect(lisbon).not.toHaveAttribute('data-open'))
    await act(async () => {})
    expect(lisbon).not.toHaveAttribute('data-open')
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('highlights the only city of a trip without any tap', async () => {
    await db.stays.delete('B')
    await seedItinerary(trip, 'owner', [day('d1', 0, 'A', [stop('s1', 'Belem', -9.2, 0)])])
    await db.places.bulkPut([place('p-lisbon', 'Lisbon', -9.1)] as never[])
    await db.stays.bulkPut([stayRow('A', 'p-lisbon', 0)] as never[])
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <TripMapProvider value={{ publish }}>
          <TripPage tripId={T} overview />
        </TripMapProvider>
      </QueryClientProvider>,
    )
    await screen.findByRole('group', { name: 'Stay Lisbon' }, { timeout: LAZY_CHUNK_TIMEOUT })
    await vi.waitFor(() => expect(last().markers.filter((m) => m.active).map((m) => m.id)).toEqual(['stay-A']))
  }, LAZY_CHUNK_TIMEOUT * 2)
})
