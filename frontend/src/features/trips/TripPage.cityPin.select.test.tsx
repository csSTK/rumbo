import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { TripPage } from './TripPage'
import { TripMapProvider, type TripMapData } from './TripMapContext'
import { LAZY_CHUNK_TIMEOUT } from '../../test/waits'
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

const publish0 = publish
const scrolled = vi.fn()
const rowScrolls = () => scrolled.mock.calls.filter(([el]) => (el as Element).classList.contains('day-row'))

function ui(openDayId?: string) {
  return (
    <QueryClientProvider client={client}>
      <TripMapProvider value={{ publish: publish0 }}>
        <TripPage tripId={T} overview openDayId={openDayId} />
      </TripMapProvider>
    </QueryClientProvider>
  )
}
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
const open = (name: string) => expect(screen.getByRole('group', { name })).toHaveAttribute('data-open')
const folded = (name: string) => expect(screen.getByRole('group', { name })).not.toHaveAttribute('data-open')

let view: ReturnType<typeof render>
async function start(openDayId?: string) {
  await seedItinerary(trip, 'owner', [
    day('d1', 0, 'A', [stop('s1', 'Belem', -9.2, 0)]),
    day('d2', 1, 'B', [stop('s2', 'Porto Ribeira', -8.5, 0)]),
  ])
  await db.places.bulkPut([place('p-lisbon', 'Lisbon', -9.1), place('p-porto', 'Porto', -8.6)] as never[])
  await db.stays.bulkPut([stayRow('A', 'p-lisbon', 0), stayRow('B', 'p-porto', 1)] as never[])
  view = render(ui(openDayId))
  await screen.findByRole('group', { name: 'Stay Porto' }, { timeout: LAZY_CHUNK_TIMEOUT })
}

beforeEach(() => {
  scrolled.mockClear()
  publish.mockClear()
  Element.prototype.scrollIntoView = function (this: Element) { scrolled(this) }
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ code: 'nf', message: 'x' }, { status: 404 }))))
})
afterEach(() => {
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('a day opened from outside', () => {
  it('unfolds its folded city, scrolls its row once and keeps the city unfolded when the day is closed', async () => {
    await start('d2')
    await vi.waitFor(() => open('Stay Porto'))
    await vi.waitFor(() => expect(rowScrolls()).toHaveLength(1))
    folded('Stay Lisbon')
    await userEvent.click(screen.getByRole('button', { name: 'Day 2' }))
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Day 2' })).toHaveAttribute('aria-expanded', 'false'))
    open('Stay Porto')
    expect(rowScrolls()).toHaveLength(1)
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('in another city than the unfolded one: switches the city and keeps it after closing', async () => {
    await start()
    act(() => last().markers.find((m) => m.id === 'stay-A')!.onSelect!())
    await vi.waitFor(() => open('Stay Lisbon'))
    view.rerender(ui('d2'))
    await vi.waitFor(() => open('Stay Porto'))
    folded('Stay Lisbon')
    await vi.waitFor(() => expect(rowScrolls()).toHaveLength(1))
    await userEvent.click(screen.getByRole('button', { name: 'Day 2' }))
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Day 2' })).toHaveAttribute('aria-expanded', 'false'))
    open('Stay Porto')
    folded('Stay Lisbon')
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('does not scroll again when the stay list changes under the open day', async () => {
    await start('d2')
    await vi.waitFor(() => expect(rowScrolls()).toHaveLength(1))
    await act(async () => {
      await db.places.put(place('p-faro', 'Faro', -7.9) as never)
      await db.stays.put(stayRow('C', 'p-faro', 2) as never)
      await db.days.put({ ...day('d3', 2, 'C', []), deleted_at: null, stops: undefined } as never)
    })
    await screen.findByRole('group', { name: 'Stay Faro' })
    open('Stay Porto')
    expect(screen.getByRole('button', { name: 'Day 2' })).toHaveAttribute('aria-expanded', 'true')
    expect(rowScrolls()).toHaveLength(1)
  }, LAZY_CHUNK_TIMEOUT * 2)
})

describe('an open day under changes of the plan', () => {
  it('moved to another stay: its new city unfolds and stays unfolded after closing', async () => {
    await start()
    act(() => last().markers.find((m) => m.id === 'stay-A')!.onSelect!())
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    await act(async () => { await db.days.update('d1', { stay_id: 'B' } as never) })
    await vi.waitFor(() => open('Stay Porto'))
    // The page and the list read the stays with separate queries: wait until the list shows the moved day.
    await within(screen.getByRole('group', { name: 'Stay Porto' })).findByRole('button', { name: 'Day 1' })
    expect(within(screen.getByRole('group', { name: 'Stay Porto' })).getByRole('button', { name: 'Day 1' })).toHaveAttribute('aria-expanded', 'true')
    await userEvent.click(screen.getByRole('button', { name: 'Day 1' }))
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Day 1' })).toHaveAttribute('aria-expanded', 'false'))
    open('Stay Porto')
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('folding the city by hand closes the day and the city stays folded', async () => {
    await start('d2')
    await vi.waitFor(() => open('Stay Porto'))
    await userEvent.click(within(screen.getByRole('group', { name: 'Stay Porto' })).getAllByRole('button')[0])
    await vi.waitFor(() => folded('Stay Porto'))
    expect(screen.queryByRole('button', { name: 'Day 2' })).not.toBeInTheDocument()
    await act(async () => {})
    folded('Stay Porto')
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('switching to Day by day and back keeps the open day and its city', async () => {
    await start('d2')
    await vi.waitFor(() => open('Stay Porto'))
    await userEvent.click(screen.getByRole('button', { name: 'Day by day' }))
    expect(screen.getByRole('button', { name: 'Day 2' })).toHaveAttribute('aria-expanded', 'true')
    await userEvent.click(screen.getByRole('button', { name: 'Cities' }))
    await vi.waitFor(() => open('Stay Porto'))
    expect(screen.getByRole('button', { name: 'Day 2' })).toHaveAttribute('aria-expanded', 'true')
    folded('Stay Lisbon')
  }, LAZY_CHUNK_TIMEOUT * 2)
})

