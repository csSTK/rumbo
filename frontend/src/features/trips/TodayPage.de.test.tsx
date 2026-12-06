import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { renderWithI18n } from '../../test/renderWithI18n'
import { TodayPage } from './TodayPage'
import { seedItinerary, type SeedDay, type SeedStop } from './testSeed'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
}))

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: '2027-06-01', end_date: '2027-06-03', travel_style: 'road_trip',
  vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1,
  created_at: '2027-05-01T10:00:00Z', updated_at: '2027-05-01T10:00:00Z',
}
const stop = (id: string, name: string, position: number, extra: Partial<SeedStop> = {}): SeedStop => ({
  id, position, place_id: `p-${id}`,
  place: { id: `p-${id}`, name, longitude: -9.1 - position, latitude: 38.7 + position, country_code: 'PT' },
  kind: 'sight', planned_arrival: null, planned_departure: null, duration_minutes: null, notes: null,
  source: 'manual', version: 1, ...extra,
})
const day = (id: string, position: number, stops: SeedStop[]): SeedDay => ({
  id, trip_id: TRIP_ID, position, title: null, notes: null, overnight_stop_id: null, version: 1, stops,
})

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('offline'))))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function renderToday() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await renderWithI18n(
    <QueryClientProvider client={client}>
      <TodayPage tripId={TRIP_ID} />
    </QueryClientProvider>,
    { language: 'de' },
  )
}

async function seed(days: SeedDay[], overrides: Record<string, unknown> = {}) {
  await seedItinerary({ ...trip, ...overrides }, 'owner', days)
  await db.places.toCollection().modify({ timezone: 'Europe/Lisbon' })
}

describe('TodayPage (de)', () => {
  it('uses the singular for one day until the trip starts', async () => {
    await seed([day('d0', 0, [stop('a', 'Lisbon', 0)])])
    vi.setSystemTime(new Date('2027-05-31T12:00:00Z'))
    await renderToday()
    expect(await screen.findByText('Noch nicht gestartet')).toBeInTheDocument()
    expect(screen.getByText(/Deine Reise startet in 1 Tag\./)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Zur Reiseübersicht' })).toBeInTheDocument()
  })

  it('uses the plural for several days until the trip starts', async () => {
    await seed([day('d0', 0, [stop('a', 'Lisbon', 0)])])
    vi.setSystemTime(new Date('2027-05-29T12:00:00Z'))
    await renderToday()
    expect(await screen.findByText(/Deine Reise startet in 3 Tagen\./)).toBeInTheDocument()
  })

  it("shows the day, stops with arrival times and the German sections", async () => {
    await seed([
      day('d0', 0, [stop('a', 'Lisbon', 0)]),
      day('d1', 1, [stop('b', 'Sintra', 1, { planned_arrival: '09:30:00', kind: 'food' })]),
    ])
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    await renderToday()
    expect(await screen.findByRole('heading', { name: /Tag 2/ })).toBeInTheDocument()
    const list = screen.getByRole('list', { name: 'Stopps heute' })
    expect(within(list).getByText('Ankunft 09:30')).toBeInTheDocument()
    expect(within(list).getByText('Essen')).toBeInTheDocument()
    expect(await screen.findByRole('heading', { name: 'Buchungen heute' })).toBeInTheDocument()
    expect(screen.getByText('Heute keine Buchungen.')).toBeInTheDocument()
    expect(await screen.findByRole('heading', { name: 'Ausgaben heute' })).toBeInTheDocument()
  })

  it('says there is nothing planned in German', async () => {
    await seed([day('d0', 0, []), day('d1', 1, [])])
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    await renderToday()
    expect(await screen.findByText('Für heute ist nichts geplant')).toBeInTheDocument()
  })

  it('shows the sun line in German', async () => {
    await seed([day('d0', 0, []), day('d1', 1, [stop('b', 'Sintra', 1)])])
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    await renderToday()
    expect(await screen.findByText('Sonnenaufgang 06:14 · Sonnenuntergang 21:03')).toBeInTheDocument()
  })
})
