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

/** A second city arrives through the local store, as a sync pull or a quick setup would write it. */
async function addPorto() {
  await db.places.put(place('p-porto', 'Porto', -8.6) as never)
  await db.stays.put(stayRow('B', 'p-porto', 1) as never)
  await db.days.put({ ...day('d3', 2, 'B', []), deleted_at: null, stops: undefined } as never)
}

beforeEach(async () => {
  publish.mockClear()
  Element.prototype.scrollIntoView = () => {}
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ code: 'nf', message: 'x' }, { status: 404 }))))
  await seedItinerary(trip, 'owner', [
    day('d1', 0, 'A', [stop('s1', 'Belem', -9.2, 0)]),
    day('d2', 1, 'A', []),
  ])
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
})
afterEach(() => {
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('a second city arrives under the only unfolded one', () => {
  it('keeps the open day visible and the map on it', async () => {
    const dayButton = await screen.findByRole('button', { name: 'Day 1' })
    await userEvent.click(dayButton)
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Day 1' })).toHaveAttribute('aria-expanded', 'true'))
    await act(addPorto)
    await screen.findByRole('group', { name: 'Stay Porto' })
    expect(screen.getByRole('group', { name: 'Stay Lisbon' })).toHaveAttribute('data-open')
    expect(screen.getByRole('button', { name: 'Day 1' })).toHaveAttribute('aria-expanded', 'true')
    expect(last().markers.filter((m) => m.active).map((m) => m.id)).toEqual(['stay-A'])
    expect(last().markers.filter((m) => !m.stay && !m.lodging).map((m) => m.name)).toEqual(['Belem'])
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('still lets the user fold that city, which closes the day', async () => {
    await userEvent.click(await screen.findByRole('button', { name: 'Day 1' }))
    await act(addPorto)
    await screen.findByRole('group', { name: 'Stay Porto' })
    await userEvent.click(screen.getByRole('button', { name: /^Lisbon/ }))
    await vi.waitFor(() => expect(screen.getByRole('group', { name: 'Stay Lisbon' })).not.toHaveAttribute('data-open'))
    expect(screen.queryByRole('button', { name: 'Day 1' })).not.toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('does not fold the unfolded city under a user who has no day open', async () => {
    await vi.waitFor(() => expect(screen.getByRole('group', { name: 'Stay Lisbon' })).toHaveAttribute('data-open'))
    await act(addPorto)
    await screen.findByRole('group', { name: 'Stay Porto' })
    expect(screen.getByRole('group', { name: 'Stay Lisbon' })).toHaveAttribute('data-open')
    expect(screen.getByRole('group', { name: 'Stay Porto' })).not.toHaveAttribute('data-open')
  }, LAZY_CHUNK_TIMEOUT * 2)
})
