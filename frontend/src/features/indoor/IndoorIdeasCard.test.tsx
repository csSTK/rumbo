import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../shared/api/apiFetch'
import { db } from '../../shared/offline/db'
import { LOCAL_WRITE_TIMEOUT } from '../../test/waits'
import { getSnapshot, resetMapChannel } from '../assistant/mapChannel'
import { seedItinerary, type SeedDay } from '../trips/testSeed'
import type { Day } from '../trips/api'
import { type DayWeather, weatherQuery } from '../weather/api'
import { IndoorIdeasCard } from './IndoorIdeasCard'
import { type IndoorIdeas, indoorMetaKey } from './api'

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('../../shared/api/apiFetch', async (orig) => ({
  ...(await orig<typeof import('../../shared/api/apiFetch')>()),
  apiFetch,
}))
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, search, onClick, ...rest }: { children: React.ReactNode; to: string; search?: unknown; onClick?: () => void }) => (
    <a href={to} data-search={JSON.stringify(search ?? null)} onClick={onClick} {...rest}>{children}</a>
  ),
}))

const TRIP = '11111111-1111-4111-8111-111111111111'
const trip = {
  id: TRIP, title: 'Lisbon', start_date: '2027-06-01', end_date: '2027-06-03', travel_style: 'city_trip',
  vehicle_profile: null, currency: 'EUR', version: 1, created_at: '2027-05-01T10:00:00Z', updated_at: '2027-05-01T10:00:00Z',
}
const seedDay = { id: 'd0', trip_id: TRIP, position: 0, title: null, notes: null, overnight_stop_id: null, version: 1, stay_id: null, stops: [] } as unknown as SeedDay
const day = { ...seedDay, stops: [] } as unknown as Day

const place = (id: string, name: string, category: string) => ({
  id, name, longitude: -9.09, latitude: 38.76, address: null, country_code: 'PT', timezone: 'Europe/Lisbon', category, bbox: null,
})
const IDEAS: IndoorIdeas = {
  anchor: { name: 'Hotel Sol', longitude: -9.14, latitude: 38.72 },
  radius_m: 5000,
  ideas: [
    { place: place('p1', 'Oceanario', 'aquarium'), category: 'aquarium', distance_m: 4200, open_today: 'open', opening_hours: 'Mo-Su 10:00-20:00' },
    { place: place('p2', 'Cafe Azul', 'cafe'), category: 'cafe', distance_m: 600, open_today: 'unknown', opening_hours: null },
  ],
}
const row = (over: Partial<DayWeather> = {}): DayWeather => ({
  day_id: 'd0', date: '2027-06-01', weather_code: 63, temp_max: 15, temp_min: 10, precipitation_mm: 8, precipitation_probability: 90,
  wind_gusts_kmh: 20, location_name: 'Lisbon', ...over,
})
const DRY = row({ weather_code: 1, precipitation_mm: 0, precipitation_probability: 5 })

async function renderCard(
  role: 'owner' | 'viewer',
  weather: DayWeather[] | 'failed',
  props: { dayDate?: string; today?: string; onAddToVote?: () => void; style?: string; copy?: boolean } = {},
) {
  await seedItinerary({ ...trip, travel_style: props.style ?? 'city_trip' }, role, [seedDay])
  if (props.copy) await db.setMeta(indoorMetaKey(TRIP, 'd0'), { ideas: IDEAS, fetchedAt: '2027-06-01T08:30:00Z' })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  if (weather !== 'failed') client.setQueryData(weatherQuery(TRIP).queryKey, { rows: weather, fetchedAt: '2027-06-01T08:00:00Z', fromDevice: false })
  render(
    <QueryClientProvider client={client}>
      <IndoorIdeasCard tripId={TRIP} day={day} dayDate={props.dayDate ?? '2027-06-01'} today={props.today ?? '2027-06-01'} onAddToVote={props.onAddToVote} />
    </QueryClientProvider>,
  )
}

const ideaCalls = () => apiFetch.mock.calls.filter(([url]) => String(url).includes('indoor-ideas'))

beforeEach(() => {
  apiFetch.mockReset()
  apiFetch.mockImplementation((url: string) =>
    String(url).includes('indoor-ideas') ? Promise.resolve(IDEAS) : Promise.reject(new TypeError('no weather')),
  )
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
  resetMapChannel()
})
afterEach(() => vi.restoreAllMocks())

describe('IndoorIdeasCard visibility', () => {
  it.each([
    ['a dry forecast', [DRY]],
    ['a missing forecast row', [row({ day_id: 'other' })]],
    ['a failed weather request', 'failed' as const],
  ])('is absent for %s and makes no ideas request', async (_name, weather) => {
    await renderCard('owner', weather)
    await new Promise((r) => setTimeout(r, 100))
    expect(screen.queryByRole('region', { name: 'Rainy day? Indoor ideas' })).toBeNull()
    expect(ideaCalls()).toHaveLength(0)
  })

  it.each(['city_trip', 'road_trip', 'backpacking'])('is shown for a rainy forecast on a %s', async (style) => {
    await renderCard('owner', [row()], { style })
    expect(await screen.findByRole('region', { name: 'Rainy day? Indoor ideas' })).toBeInTheDocument()
  })

  it('is shown for viewers, without any add control', async () => {
    await renderCard('viewer', [row()])
    expect(await screen.findByText('Oceanario')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Add .* to this day$/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /More actions/ })).toBeNull()
  })

  it('is absent outside the rain window', async () => {
    await renderCard('owner', [row()], { dayDate: '2027-06-01', today: '2027-05-30' })
    await new Promise((r) => setTimeout(r, 100))
    expect(screen.queryByRole('region')).toBeNull()
  })

  it('is shown for tomorrow', async () => {
    await renderCard('owner', [row()], { dayDate: '2027-06-01', today: '2027-05-31' })
    expect(await screen.findByRole('region', { name: 'Rainy day? Indoor ideas' })).toBeInTheDocument()
  })
})

describe('IndoorIdeasCard rows', () => {
  it('shows category, distance and hours, and Hours unknown when unknown', async () => {
    await renderCard('owner', [row()])
    expect(await screen.findByText('Aquarium · 4.2 km · Mo-Su 10:00-20:00')).toBeInTheDocument()
    expect(screen.getByText('Cafe · 0.6 km · Hours unknown')).toBeInTheDocument()
    expect(screen.queryByText(/May be outdated/)).toBeNull()
  })

  it('shows the empty state when nothing is open nearby', async () => {
    apiFetch.mockResolvedValue({ ...IDEAS, ideas: [] })
    await renderCard('owner', [row()])
    expect(await screen.findByText('Nothing open nearby found.')).toBeInTheDocument()
  })

  it('says so on a rate limit', async () => {
    apiFetch.mockRejectedValue(new ApiError(429, { code: 'x', message: 'no' }))
    await renderCard('owner', [row()])
    expect(await screen.findByText('Too many searches. Try again in a minute.')).toBeInTheDocument()
  })

  it('shows the device copy as maybe outdated and makes no request offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await renderCard('owner', [row()], { copy: true })
    expect(await screen.findByText('Oceanario')).toBeInTheDocument()
    expect(screen.getByText(/May be outdated/)).toBeInTheDocument()
    expect(ideaCalls()).toHaveLength(0)
  })
})

describe('IndoorIdeasCard actions', () => {
  it('adds one stop with the place id through the outbox, also offline, and shows the row as added', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await renderCard('owner', [row()], { copy: true })
    await userEvent.click(await screen.findByRole('button', { name: 'Add Oceanario to this day' }))
    await waitFor(async () => expect(await db.outbox.where('table').equals('stops').toArray()).toHaveLength(1), { timeout: LOCAL_WRITE_TIMEOUT })
    const [entry] = await db.outbox.where('table').equals('stops').toArray()
    expect(entry.data).toMatchObject({ place_id: 'p1', day_id: 'd0', kind: 'sight' })
    expect(await screen.findByRole('button', { name: 'Oceanario is added' })).toBeDisabled()
  })

  it('has Save to wishlist and, when offered, Add to vote in the row menu', async () => {
    const onAddToVote = vi.fn()
    await renderCard('owner', [row()], { onAddToVote })
    await userEvent.click(await screen.findByRole('button', { name: 'More actions for Oceanario' }))
    expect(screen.getByRole('menuitem', { name: 'Save to wishlist' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('menuitem', { name: 'Add to vote' }))
    expect(onAddToVote).toHaveBeenCalledWith(expect.objectContaining({ category: 'aquarium' }))
  })

  it('hides Add to vote when there is no vote path', async () => {
    await renderCard('owner', [row()])
    await userEvent.click(await screen.findByRole('button', { name: 'More actions for Oceanario' }))
    expect(screen.queryByRole('menuitem', { name: 'Add to vote' })).toBeNull()
    await userEvent.click(screen.getByRole('menuitem', { name: 'Save to wishlist' }))
    await waitFor(async () => expect(await db.outbox.where('table').equals('wishlist_items').toArray()).toHaveLength(1), { timeout: LOCAL_WRITE_TIMEOUT })
  })

  it('flies the map to the place and links to the trip map at that day when a row is tapped', async () => {
    await renderCard('owner', [row()])
    const link = await screen.findByRole('link', { name: 'Show Oceanario on the map' })
    expect(link).toHaveAttribute('data-search', JSON.stringify({ day: 'd0', view: 'map' }))
    const before = getSnapshot().fly?.seq ?? 0
    await act(async () => void (await userEvent.click(link)))
    expect(getSnapshot().fly?.point).toEqual({ lat: 38.76, lon: -9.09 })
    expect(getSnapshot().fly?.seq).toBeGreaterThan(before)
    expect(within(link).getByText('Oceanario')).toBeInTheDocument()
  })
})
