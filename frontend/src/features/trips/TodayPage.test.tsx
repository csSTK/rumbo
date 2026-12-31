import { readFileSync } from 'node:fs'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { LOCAL_WRITE_TIMEOUT } from '../../test/waits'
import { meQuery } from '../auth/api'
import { membersQuery } from './members/api'
import { weatherQuery } from '../weather/api'
import { TodayPage } from './TodayPage'
import { seedItinerary, type SeedDay, type SeedStop } from './testSeed'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, search }: { children: React.ReactNode; to: string; search?: unknown }) => (
    <a href={to} data-search={JSON.stringify(search ?? null)}>
      {children}
    </a>
  ),
}))

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: '2027-06-01', end_date: '2027-06-03', travel_style: 'road_trip',
  vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1,
  created_at: '2027-05-01T10:00:00Z', updated_at: '2027-05-01T10:00:00Z',
}

function stop(id: string, name: string, position: number, extra: Partial<SeedStop> = {}): SeedStop {
  return {
    id, position, place_id: `p-${id}`,
    place: { id: `p-${id}`, name, longitude: -9.1 - position, latitude: 38.7 + position, country_code: 'PT' },
    kind: 'sight', planned_arrival: null, planned_departure: null, duration_minutes: null, notes: null,
    source: 'manual', version: 1, ...extra,
  }
}
function day(id: string, position: number, stops: SeedStop[]): SeedDay {
  return { id, trip_id: TRIP_ID, position, title: null, notes: null, overnight_stop_id: null, version: 1, stops }
}
const leg = (from: string, to: string) => ({
  from_stop_id: from, to_stop_id: to, status: 'computed', mode: 'car', distance_m: 95_000, duration_s: 4800,
  geometry: null, toll_countries: [],
})

const days = () => [
  day('d0', 0, [stop('a', 'Lisbon', 0, { planned_arrival: '09:00:00' })]),
  day('d1', 1, [
    stop('b', 'Sintra', 1, { planned_arrival: '09:30:00', planned_departure: '11:00:00' }),
    stop('c', 'Cascais', 2, { planned_arrival: '12:30:00', planned_departure: '14:00:00' }),
  ]),
  day('d2', 2, [stop('d', 'Porto', 3)]),
]

const ME = { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en' as const, theme: 'system' as const }
const MEMBERS = [
  { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' as const },
  { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' as const },
]

function renderToday(members: typeof MEMBERS = [], viaCache = true, rainyDayId: string | null = null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(meQuery.queryKey, ME)
  if (members.length > 0 && viaCache) client.setQueryData(membersQuery(TRIP_ID).queryKey, members)
  if (rainyDayId) {
    client.setQueryData(weatherQuery(TRIP_ID).queryKey, {
      rows: [{ day_id: rainyDayId, date: '2027-06-02', weather_code: 63, temp_max: 15, temp_min: 10, precipitation_mm: 8, precipitation_probability: 90, wind_gusts_kmh: 20, location_name: 'Lisbon' }],
      fetchedAt: '2027-06-02T08:00:00Z',
      fromDevice: false,
    })
  }
  render(
    <QueryClientProvider client={client}>
      <TodayPage tripId={TRIP_ID} />
    </QueryClientProvider>,
  )
}

let fetchMock: ReturnType<typeof vi.fn>
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  fetchMock = vi.fn(() => Promise.reject(new TypeError('offline')))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** Places are seeded in Lisbon (synced places carry their IANA zone). */
async function seed(overrides: Record<string, unknown> = {}, timezone: string | null = 'Europe/Lisbon') {
  await seedItinerary({ ...trip, ...overrides }, 'owner', days(), [leg('a', 'b'), leg('b', 'c'), leg('c', 'd')])
  await db.places.toCollection().modify({ timezone })
}

describe('TodayPage rainy day', () => {
  it("shows the indoor ideas card for today's day on a rainy forecast and not on a dry one", async () => {
    await seed()
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    fetchMock.mockImplementation((url: string) =>
      String(url).includes('indoor-ideas')
        ? Promise.resolve(Response.json({ anchor: null, radius_m: 5000, ideas: [] }))
        : Promise.reject(new TypeError('offline')),
    )
    const dayId = (await db.days.toArray()).find((d) => d.position === 1)?.id as string
    renderToday([], true, dayId)
    expect(await screen.findByRole('region', { name: 'Rainy day? Indoor ideas' })).toBeInTheDocument()
  })

  it('marks the outdoor stop of a rainy today, keeps order and writes no outbox entry', async () => {
    await seed()
    await db.places.update('p-b', { category: 'park' })
    await db.places.update('p-c', { category: 'museum' })
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    const dayId = (await db.days.toArray()).find((d) => d.position === 1)?.id as string
    renderToday([], true, dayId)
    const list = await screen.findByRole('list', { name: "Today's stops" })
    await waitFor(() => expect(within(list).getAllByText('Outdoor')).toHaveLength(1))
    const rows = within(list).getAllByRole('listitem')
    expect(rows[0]).toHaveTextContent('Sintra')
    expect(rows[0]).toHaveTextContent('Outdoor')
    expect(rows[1]).toHaveTextContent('Cascais')
    expect(rows[1]).not.toHaveTextContent('Outdoor')
    expect(await db.outbox.count()).toBe(0)
  })

  it('shows no outdoor hint on a dry day', async () => {
    await seed()
    await db.places.update('p-b', { category: 'park' })
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    renderToday([], true, null)
    const list = await screen.findByRole('list', { name: "Today's stops" })
    expect(within(list).queryByText('Outdoor')).toBeNull()
  })

  it('shows no card without a forecast', async () => {
    await seed()
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    renderToday()
    await screen.findByRole('heading', { name: /Day 2/ })
    expect(screen.queryByRole('region', { name: 'Rainy day? Indoor ideas' })).toBeNull()
  })
})

describe('TodayPage', () => {
  it("shows today's day with its stops and planned times, read from the local store without network", async () => {
    await seed()
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z')) // Lisbon 10:00, day 2
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    renderToday()
    expect(await screen.findByRole('heading', { name: /Day 2/ })).toBeInTheDocument()
    const list = screen.getByRole('list', { name: "Today's stops" })
    const rows = within(list).getAllByRole('listitem')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveTextContent('Sintra')
    expect(rows[0]).toHaveTextContent('Arrives 09:30')
    expect(rows[1]).toHaveTextContent('Cascais')
    // Only best-effort lookups (home currency in the spending section, the notification bell, holidays and the forecast with their device copy) may try the network; their failure is harmless.
    expect(fetchMock.mock.calls.filter(([url]) => url !== '/api/auth/me' && url !== `/api/trips/${TRIP_ID}/holidays` && url !== `/api/trips/${TRIP_ID}/weather` && url !== `/api/trips/${TRIP_ID}/days/d1/schedule` && !String(url).startsWith('/api/notifications'))).toEqual([])
  })

  it("shows the essentials of today's country from the last stop, offline", async () => {
    await seed()
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    renderToday()
    expect(await screen.findByRole('link', { name: 'All essentials' }, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Essentials' })).toBeInTheDocument()
  })

  it("shows the opening hours of today's stops from the local store while offline, Hours unknown for a stop without a rule", async () => {
    await seed()
    await db.places.update('p-b', { opening_hours: 'Mo-Su 10:00-18:00' })
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    renderToday()
    const list = await screen.findByRole('list', { name: "Today's stops" })
    expect(await within(list).findByText('Open 10:00–18:00')).toBeInTheDocument()
    expect(within(list).getAllByText('Hours unknown')).toHaveLength(1)
  })

  it('shows no opens-later hint even when the first timed stop arrives before its place opens', async () => {
    await seed()
    await db.places.update('p-a', { opening_hours: 'Mo-Su 10:00-18:00' }) // first timed stop at 09:00
    vi.setSystemTime(new Date('2027-06-01T07:30:00Z')) // Lisbon 08:30, day 1
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    renderToday()
    const list = await screen.findByRole('list', { name: "Today's stops" })
    expect(await within(list).findByText('Open 10:00–18:00')).toBeInTheDocument() // hours loaded, hint would be due
    expect(screen.queryByText(/Opens at/)).toBeNull()
    expect(screen.queryByRole('note')).toBeNull()
  })

  it('shows the next leg (drive time and distance) to the first stop not yet left', async () => {
    await seed()
    vi.setSystemTime(new Date('2027-06-02T10:30:00Z')) // Lisbon 11:30: left Sintra, heading to Cascais
    renderToday()
    await screen.findByRole('region', { name: 'Next leg' }, { timeout: LOCAL_WRITE_TIMEOUT })
    // The legs arrive after the card; query the region again so a re-mounted card is never read stale.
    await waitFor(() => {
      const next = screen.getByRole('region', { name: 'Next leg' })
      expect(next).toHaveTextContent('Cascais')
      expect(next).toHaveTextContent('1 h 20 min')
      expect(next).toHaveTextContent('95 km')
    }, { timeout: LOCAL_WRITE_TIMEOUT })
  })

  it('says walking time for a city trip whose next leg is not computed yet', async () => {
    await seedItinerary({ ...trip, travel_style: 'city_trip', vehicle_profile: null }, 'owner', days(), [])
    await db.places.toCollection().modify({ timezone: 'Europe/Lisbon' })
    vi.setSystemTime(new Date('2027-06-02T10:30:00Z'))
    renderToday()
    const next = await screen.findByRole('region', { name: 'Next leg' }, { timeout: LOCAL_WRITE_TIMEOUT })
    expect(next).toHaveTextContent('Walking time not available yet')
    expect(next).not.toHaveTextContent('Drive')
  })

  it('offers an open-in-maps link built from the next stop coordinates only', async () => {
    await seed()
    vi.setSystemTime(new Date('2027-06-02T10:30:00Z'))
    renderToday()
    const link = await screen.findByRole('link', { name: 'Open in maps (opens in a new tab)' }, { timeout: LOCAL_WRITE_TIMEOUT })
    expect(link).toHaveAttribute('href', 'https://www.google.com/maps/dir/?api=1&destination=40.7%2C-11.1')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    expect(link).toHaveAttribute('target', '_blank')
  })

  it('offers a take-transit link to the next stop on a city trip only', async () => {
    await seedItinerary({ ...trip, travel_style: 'city_trip', vehicle_profile: null }, 'owner', days(), [])
    await db.places.toCollection().modify({ timezone: 'Europe/Lisbon' })
    vi.setSystemTime(new Date('2027-06-02T10:30:00Z'))
    renderToday()
    const link = await screen.findByRole('link', { name: 'Take transit (opens in a new tab)' }, { timeout: LOCAL_WRITE_TIMEOUT })
    expect(link).toHaveAttribute(
      'href',
      'https://www.google.com/maps/dir/?api=1&origin=39.7%2C-10.1&destination=40.7%2C-11.1&travelmode=transit',
    )
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  })

  it('shows no take-transit link on a road trip', async () => {
    await seed()
    vi.setSystemTime(new Date('2027-06-02T10:30:00Z'))
    renderToday()
    await screen.findByRole('link', { name: /Open in maps/ }, { timeout: LOCAL_WRITE_TIMEOUT })
    expect(screen.queryByRole('link', { name: /Take transit/ })).not.toBeInTheDocument()
  })

  it('says the day is done when every stop is behind us', async () => {
    await seed()
    vi.setSystemTime(new Date('2027-06-02T20:00:00Z'))
    renderToday()
    expect(await screen.findByText(/all done for today/i)).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Next leg' })).not.toBeInTheDocument()
  })

  it('marks done stops with a Done label instead of fading the row', async () => {
    await seed()
    vi.setSystemTime(new Date('2027-06-02T20:00:00Z'))
    renderToday()
    const list = await screen.findByRole('list', { name: "Today's stops" }, { timeout: LOCAL_WRITE_TIMEOUT })
    const items = within(list).getAllByRole('listitem')
    expect(items.length).toBeGreaterThan(0)
    for (const item of items) expect(within(item).getByText('Done')).toBeInTheDocument()
  })

  it('shows no Done label on the next stop', async () => {
    await seed()
    vi.setSystemTime(new Date('2027-06-02T10:30:00Z'))
    renderToday()
    const list = await screen.findByRole('list', { name: "Today's stops" }, { timeout: LOCAL_WRITE_TIMEOUT })
    const items = within(list).getAllByRole('listitem')
    const next = items.filter((i) => i.hasAttribute('data-next'))
    expect(next.length).toBe(1)
    expect(within(next[0]).queryByText('Done')).not.toBeInTheDocument()
  })

  it('keeps a 22:00-01:00 stop current at 23:30 and not done, offline', async () => {
    const night = [day('d1', 1, [stop('n', 'Bar', 0, { planned_arrival: '22:00:00', planned_departure: '01:00:00' })])]
    await seedItinerary(trip, 'owner', night, [])
    await db.places.toCollection().modify({ timezone: 'Europe/Lisbon' })
    vi.setSystemTime(new Date('2027-06-02T22:30:00Z')) // Lisbon 23:30
    renderToday()
    const list = await screen.findByRole('list', { name: "Today's stops" }, { timeout: LOCAL_WRITE_TIMEOUT })
    const [item] = within(list).getAllByRole('listitem')
    expect(within(item).queryByText('Done')).not.toBeInTheDocument()
  })

  it('does not fade done rows with opacity', () => {
    const css = readFileSync('src/features/trips/today/today.css', 'utf8')
    const start = css.indexOf('.today__stop[data-done]')
    expect(start).toBeGreaterThan(-1)
    const block = css.slice(start, css.indexOf('}', start))
    expect(block).not.toMatch(/opacity/)
  })

  it('uses the stop time zone: just before local midnight is still the previous day', async () => {
    await seed()
    vi.setSystemTime(new Date('2027-06-01T22:59:00Z')) // Lisbon 23:59 on day 1
    renderToday()
    expect(await screen.findByRole('heading', { name: /Day 1/ })).toBeInTheDocument()
  })

  it('moves on to the next day at local midnight', async () => {
    await seed()
    vi.setSystemTime(new Date('2027-06-01T23:00:00Z')) // Lisbon 00:00 on day 2
    renderToday()
    expect(await screen.findByRole('heading', { name: /Day 2/ })).toBeInTheDocument()
  })

  it('shows a friendly empty state before the trip, with a way back to the overview', async () => {
    await seed()
    vi.setSystemTime(new Date('2027-05-20T12:00:00Z'))
    renderToday()
    expect(await screen.findByText(/starts in 12 days/i)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Trip overview' })).toHaveAttribute('data-search', '{"overview":true}')
    expect(screen.queryByRole('list', { name: "Today's stops" })).not.toBeInTheDocument()
  })

  it('shows a friendly empty state after the trip', async () => {
    await seed()
    vi.setSystemTime(new Date('2027-06-10T12:00:00Z'))
    renderToday()
    expect(await screen.findByText(/this trip is over/i)).toBeInTheDocument()
  })

  it('asks for trip dates when there are none', async () => {
    await seed({ start_date: null, end_date: null })
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    renderToday()
    expect(await screen.findByText(/add trip dates/i)).toBeInTheDocument()
  })

  it('falls back to the device time zone when places carry none', async () => {
    const deviceTz = process.env.TZ
    process.env.TZ = 'Pacific/Auckland'
    try {
      await seed({}, null)
      vi.setSystemTime(new Date('2027-06-01T13:00:00Z')) // Auckland Jun 2 01:00: day 2 there, day 1 in Lisbon
      renderToday()
      expect(await screen.findByRole('heading', { name: /Day 2/ })).toBeInTheDocument()
    } finally {
      if (deviceTz === undefined) delete process.env.TZ
      else process.env.TZ = deviceTz
    }
  })

  it("still lists today's bookings on a day without stops", async () => {
    await seed({ end_date: '2027-06-05' })
    await db.bookings.put({
      id: 'bk', version: 1, deleted_at: null, trip_id: TRIP_ID, stop_id: null, type: 'accommodation', provider: 'Hotel Sol',
      confirmation_code: null, starts_at: '2027-06-05T14:00:00Z', ends_at: '2027-06-07T10:00:00Z', start_place_id: null,
      end_place_id: null, price_minor: null, currency: null, details: {}, has_attachment: false, source: 'manual',
    } as never)
    vi.setSystemTime(new Date('2027-06-05T12:00:00Z'))
    renderToday()
    expect(await screen.findByText(/nothing planned for today/i)).toBeInTheDocument()
    expect(await screen.findByText('Check-in 15:00')).toBeInTheDocument()
  })

  it('shows an empty day when nothing is planned for today', async () => {
    await seed({ end_date: '2027-06-05' })
    vi.setSystemTime(new Date('2027-06-05T12:00:00Z'))
    renderToday()
    expect(await screen.findByText(/nothing planned for today/i)).toBeInTheDocument()
  })

  it('prefers the cached computed ETAs over planned times when online', async () => {
    await seed()
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    fetchMock.mockImplementation((url: string) =>
      url === `/api/trips/${TRIP_ID}/days/d1/schedule`
        ? Promise.resolve(
            Response.json({
              day_id: 'd1', day_start: '08:00:00', issues: [],
              stops: [
                { stop_id: 'b', arrival: '09:45:00', departure: '11:00:00', arrival_fixed: false, departure_fixed: true, duration_minutes: 60, duration_is_default: false, unknown: false, next_day: false },
                { stop_id: 'c', arrival: '12:40:00', departure: '14:00:00', arrival_fixed: false, departure_fixed: false, duration_minutes: 60, duration_is_default: false, unknown: false, next_day: false },
              ],
            }),
          )
        : Promise.reject(new TypeError('offline')),
    )
    renderToday()
    expect(await screen.findByText(/Arrives ~09:45/)).toBeInTheDocument()
  })

  it('reads the stored schedule offline after a cold start', async () => {
    await seed()
    await db.setMeta(`schedule:${TRIP_ID}:d1`, {
      day_id: 'd1', day_start: '08:00:00', issues: [],
      stops: [
        { stop_id: 'b', arrival: '09:45:00', departure: '11:00:00', arrival_fixed: false, departure_fixed: true, duration_minutes: 60, duration_is_default: false, unknown: false, next_day: false },
      ],
    })
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    renderToday()
    expect(await screen.findByText(/Arrives ~09:45/)).toBeInTheDocument()
  })

  it('keeps the Today sections for bookings and spending as extension points', async () => {
    await seed()
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    renderToday()
    await screen.findByRole('heading', { name: /Day 2/ })
    expect(document.querySelector('[data-today-section="extensions"]')).not.toBeNull()
  })

  it("shows the current stay and the night number, e.g. 'Night 2 of 3'", async () => {
    await seed()
    await db.places.put({ id: 'p-porto', version: 1, deleted_at: null, name: 'Porto', longitude: -8.61, latitude: 41.15, country_code: 'PT', timezone: 'Europe/Lisbon' })
    await db.stays.put({ id: 'st1', trip_id: TRIP_ID, place_id: 'p-porto', position: 0, nights: 3, notes: null, version: 1, deleted_at: null })
    for (const id of ['d0', 'd1', 'd2']) await db.days.update(id, { stay_id: 'st1' })
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z')) // Lisbon 10:00, day 2 = second night of the stay
    renderToday()
    expect(await screen.findByText('Porto · Night 2 of 3')).toBeInTheDocument()
  })

  it('labels a day without a stay that has transport as a travel day', async () => {
    await seed()
    await db.places.put({ id: 'p-ham', version: 1, deleted_at: null, name: 'Hamburg', longitude: 9.99, latitude: 53.63, country_code: 'DE', timezone: 'Europe/Berlin' })
    await db.places.put({ id: 'p-lis', version: 1, deleted_at: null, name: 'Lisbon', longitude: -9.13, latitude: 38.77, country_code: 'PT', timezone: 'Europe/Lisbon' })
    await db.bookings.put({
      id: 'fl', version: 1, deleted_at: null, trip_id: TRIP_ID, type: 'flight', start_place_id: 'p-ham', end_place_id: 'p-lis',
      starts_at: '2027-06-02T06:00:00Z', ends_at: '2027-06-02T09:00:00Z', details: { flight_number: 'TP1' },
    } as never)
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    renderToday()
    expect(await screen.findByText('Travel day')).toBeInTheDocument()
  })

  it('shows no travel day label on a day with a stay', async () => {
    await seed()
    await db.places.put({ id: 'p-ham', version: 1, deleted_at: null, name: 'Hamburg', longitude: 9.99, latitude: 53.63, country_code: 'DE', timezone: 'Europe/Berlin' })
    await db.places.put({ id: 'p-lis', version: 1, deleted_at: null, name: 'Lisbon', longitude: -9.13, latitude: 38.77, country_code: 'PT', timezone: 'Europe/Lisbon' })
    await db.bookings.put({
      id: 'fl', version: 1, deleted_at: null, trip_id: TRIP_ID, type: 'flight', start_place_id: 'p-ham', end_place_id: 'p-lis',
      starts_at: '2027-06-02T06:00:00Z', ends_at: '2027-06-02T09:00:00Z', details: { flight_number: 'TP1' },
    } as never)
    await db.stays.put({ id: 'st1', trip_id: TRIP_ID, place_id: 'p-lis', position: 0, nights: 3, notes: null, version: 1, deleted_at: null })
    for (const id of ['d0', 'd1', 'd2']) await db.days.update(id, { stay_id: 'st1' })
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    renderToday()
    await screen.findByText('Lisbon · Night 2 of 3')
    expect(screen.queryByText('Travel day')).not.toBeInTheDocument()
  })

  it('shows no stay line for a day outside any stay', async () => {
    await seed()
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    renderToday()
    await screen.findByRole('heading', { name: /Day 2/ })
    expect(screen.queryByText(/Night \d+ of \d+/)).not.toBeInTheDocument()
  })

  it("lists who joins today and hints when I am not joining", async () => {
    await seed()
    await db.day_absences.put({ id: 'a1', version: 1, deleted_at: null, trip_id: TRIP_ID, day_id: 'd1', user_id: 'u2' })
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    renderToday(MEMBERS)
    expect(await screen.findByText('Joining today: You')).toBeInTheDocument()
    expect(screen.queryByText("You're not joining today.")).not.toBeInTheDocument()
  })

  it("tells me when I skip today", async () => {
    await seed()
    await db.day_absences.put({ id: 'a1', version: 1, deleted_at: null, trip_id: TRIP_ID, day_id: 'd1', user_id: 'u1' })
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    renderToday(MEMBERS)
    expect(await screen.findByText("You're not joining today.")).toBeInTheDocument()
    expect(screen.getByText('Joining today: Bo')).toBeInTheDocument()
  })

  it("shows no participation for a single-member trip", async () => {
    await seed()
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    renderToday([MEMBERS[0]])
    await screen.findAllByText('Sintra')
    expect(screen.queryByText(/Joining today/)).not.toBeInTheDocument()
  })

  it("shows participation offline from the stored member list", async () => {
    await seed()
    await db.setMeta(`members:${TRIP_ID}`, MEMBERS)
    await db.day_absences.put({ id: 'a1', version: 1, deleted_at: null, trip_id: TRIP_ID, day_id: 'd1', user_id: 'u1' })
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    renderToday(MEMBERS, false)
    expect(await screen.findByText('Joining today: Bo')).toBeInTheDocument()
    expect(screen.getByText("You're not joining today.")).toBeInTheDocument()
  })

  it('shows the holiday badge in the day header on a holiday and not on a normal day', async () => {
    await seed()
    const holidays = [{ day_id: 'd1', date: '2027-06-02', country: 'PT', holidays: [{ local_name: 'Corpo de Deus', name: 'Corpus Christi' }] }]
    fetchMock.mockImplementation((url: string) =>
      url === `/api/trips/${TRIP_ID}/holidays` ? Promise.resolve(Response.json(holidays)) : Promise.reject(new TypeError('offline')),
    )
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    renderToday()
    const badge = await screen.findByLabelText(/Public holiday: Corpo de Deus, Corpus Christi/)
    expect(badge).toHaveTextContent('Corpo de Deus')
  })

  it('shows no holiday badge on a normal day', async () => {
    await seed()
    const holidays = [{ day_id: 'd0', date: '2027-06-01', country: 'PT', holidays: [{ local_name: 'Corpo de Deus', name: 'Corpus Christi' }] }]
    const calls: string[] = []
    fetchMock.mockImplementation((url: string) => {
      calls.push(url)
      return url === `/api/trips/${TRIP_ID}/holidays` ? Promise.resolve(Response.json(holidays)) : Promise.reject(new TypeError('offline'))
    })
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    renderToday()
    await screen.findByRole('heading', { name: /Day 2/ })
    await waitFor(() => expect(calls).toContain(`/api/trips/${TRIP_ID}/holidays`))
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByLabelText(/Public holiday/)).not.toBeInTheDocument()
  })
})

describe('TodayPage day title', () => {
  it("names a titled day by its title in the header, not 'Day N'", async () => {
    await seed()
    const d1 = (await db.days.toArray()).find((d) => d.position === 1) as { id: string }
    await db.days.update(d1.id, { title: 'Sintra and the coast' })
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    renderToday()
    expect(await screen.findByRole('heading', { name: /Sintra and the coast/ })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: /Day 2/ })).toBeNull()
  })

  it("keeps 'Day N' for an untitled day", async () => {
    await seed()
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    renderToday()
    expect(await screen.findByRole('heading', { name: /Day 2/ })).toBeInTheDocument()
  })
})

describe('TodayPage day link', () => {
  it("links back to the trip with today's day open", async () => {
    await seed()
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    renderToday()
    await screen.findByRole('heading', { name: /Day 2/ })
    expect(screen.getByRole('link', { name: 'Trip overview' })).toHaveAttribute('data-search', '{"overview":true,"day":"d1"}')
  })
})

describe('TodayPage on desktop', () => {
  it('drops the back link and marks the desktop layout', async () => {
    await seed()
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }))
    renderToday()
    await screen.findByRole('heading', { name: /Day 2/ })
    expect(document.querySelector('.today')).toHaveAttribute('data-layout', 'desktop')
    expect(document.querySelector('.today__back')).toBeNull()
  })

  it('names the section Today instead of repeating the trip title the shared panel header shows', async () => {
    await seed()
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }))
    renderToday()
    await screen.findByRole('heading', { name: /Day 2/ })
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/^Today$/)
    expect(screen.queryByText('Portugal')).toBeNull()
  })

  it('names the section Today before the trip starts too', async () => {
    await seed()
    vi.setSystemTime(new Date('2027-05-01T09:00:00Z'))
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }))
    renderToday()
    expect(await screen.findByRole('heading', { level: 1, name: 'Today' })).toBeInTheDocument()
    expect(screen.queryByText('Portugal')).toBeNull()
  })

  it('keeps the trip title as the heading on the phone', async () => {
    await seed()
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    renderToday()
    expect(await screen.findByRole('heading', { level: 1, name: 'Portugal' })).toBeInTheDocument()
  })

  it('uses the phone layout below the desktop breakpoint', async () => {
    await seed()
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    renderToday()
    await screen.findByRole('heading', { name: /Day 2/ })
    expect(document.querySelector('.today')).toHaveAttribute('data-layout', 'phone')
  })

  it('shows the sun line of the stay in its zone', async () => {
    await seed()
    await db.places.put({ id: 'p-porto', version: 1, deleted_at: null, name: 'Porto', longitude: -8.61, latitude: 41.15, country_code: 'PT', timezone: 'Europe/Lisbon' })
    await db.stays.put({ id: 'st1', trip_id: TRIP_ID, place_id: 'p-porto', position: 0, nights: 3, notes: null, version: 1, deleted_at: null })
    for (const id of ['d0', 'd1', 'd2']) await db.days.update(id, { stay_id: 'st1' })
    vi.setSystemTime(new Date('2027-06-02T09:00:00Z'))
    renderToday()
    expect(await screen.findByText('Sunrise 06:04 AM · Sunset 09:01 PM')).toBeInTheDocument()
  })

  it('shows no sun line without trip dates', async () => {
    await seed({ start_date: null, end_date: null })
    renderToday()
    await screen.findByText(/No dates yet/i)
    expect(screen.queryByText(/Sunrise/)).not.toBeInTheDocument()
  })
})
