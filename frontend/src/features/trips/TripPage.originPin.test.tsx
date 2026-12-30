import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen } from '@testing-library/react'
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

const T = '22222222-2222-4222-8222-222222222222'
const HOME = 'p-home'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: T, title: 'Lisbon and Porto', start_date: '2027-06-01', end_date: '2027-06-02', travel_style: 'city_trip', vehicle_profile: null,
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null,
  cover_image_url: null, origin_place_id: HOME, version: 1, created_at: NOW, updated_at: NOW,
}
const stop = (id: string, name: string, lng: number, position: number): SeedStop => ({
  id, position, place_id: `p-${id}`, place: { id: `p-${id}`, name, longitude: lng, latitude: 38, country_code: 'PT' },
  kind: 'sight', planned_arrival: null, planned_departure: null, duration_minutes: null, notes: null, source: 'manual', version: 1,
})
const day = (id: string, position: number, stay: string, stops: SeedStop[]): SeedDay =>
  ({ id, trip_id: T, position, title: null, notes: null, overnight_stop_id: null, stay_id: stay, version: 1, stops }) as SeedDay
const place = (id: string, name: string, lng: number, lat = 38) => ({
  id, version: 1, deleted_at: null, name, longitude: lng, latitude: lat, address: null, country_code: 'PT', timezone: null, category: 'city',
})
const stayRow = (id: string, place_id: string, position: number) => ({ id, version: 1, trip_id: T, place_id, position, nights: 1, notes: null, deleted_at: null })

const publish = vi.fn<(data: TripMapData | null) => void>()
const last = () => publish.mock.calls.filter((c) => c[0] !== null).at(-1)![0]!
const pin = (id: string) => last().markers.find((m) => m.id === id)!

async function renderPage() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TripMapProvider value={{ publish }}>
        <TripPage tripId={T} overview />
      </TripMapProvider>
    </QueryClientProvider>,
  )
  return screen.findByRole('group', { name: 'Stay Lisbon' }, { timeout: LAZY_CHUNK_TIMEOUT })
}

beforeEach(async () => {
  publish.mockClear()
  Element.prototype.scrollIntoView = function () {}
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ code: 'nf', message: 'x' }, { status: 404 }))))
  await seedItinerary(trip, 'owner', [
    day('d1', 0, 'A', [stop('s1', 'Belem', -9.2, 0)]),
    day('d2', 1, 'B', [stop('s2', 'Porto Ribeira', -8.5, 0)]),
  ])
  await db.places.bulkPut([
    place('p-lisbon', 'Lisbon', -9.1), place('p-porto', 'Porto', -8.6), place(HOME, 'Hamburg', 10, 53.5),
  ] as never[])
  await db.stays.bulkPut([stayRow('A', 'p-lisbon', 0), stayRow('B', 'p-porto', 1)] as never[])
  // The flight leaves the origin on day 1; a city trip has no origin legs, so only the transport puts the home pin there.
  await db.bookings.put({
    id: 'flight-in', version: 1, deleted_at: null, trip_id: T, stop_id: null, type: 'flight', provider: 'TAP',
    confirmation_code: null, starts_at: '2027-06-01T12:00:00Z', ends_at: '2027-06-01T15:00:00Z', start_place_id: HOME,
    end_place_id: 'p-lisbon', price_minor: null, currency: null, details: { flight_number: 'TP 1' }, has_attachment: false, source: 'manual',
  } as never)
})
afterEach(() => {
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('the home pin follows the flights from the origin', () => {
  it('passes the home pin to the map on the day the flight leaves, and not on a day without it', async () => {
    await renderPage()
    await vi.waitFor(() => expect(pin('stay-A').onSelect).toBeTypeOf('function'))
    act(() => pin('stay-A').onSelect!())
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    await vi.waitFor(() => expect(last().markers.map((m) => m.id)).toContain(`home-${HOME}`))
    expect(last().markers.find((m) => m.id === `home-${HOME}`)).toMatchObject({ home: true, lngLat: [10, 53.5] })
    act(() => pin('stay-B').onSelect!())
    await userEvent.click(await screen.findByRole('button', { name: 'Day 2' }))
    await vi.waitFor(() => expect(last().markers.map((m) => m.id)).not.toContain(`home-${HOME}`))
    expect(pin('stay-B')).toBeDefined()
  }, LAZY_CHUNK_TIMEOUT * 2)
})
