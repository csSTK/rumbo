import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { renderWithI18n } from '../../test/renderWithI18n'
import { LOCAL_WRITE_TIMEOUT } from '../../test/waits'
import { authConfigQuery } from '../auth/api'
import { TodayPage } from './TodayPage'
import { seedItinerary, type SeedDay, type SeedStop } from './testSeed'
import { transitConfigMetaKey, transitMetaKey, type CachedTransitPlan } from './transit/api'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => <a href={to}>{children}</a>,
}))

const SOURCES = 'https://transitous.example/sources'
const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: '2027-06-01', end_date: '2027-06-03', travel_style: 'city_trip',
  vehicle_profile: null, max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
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
const days = (extra: SeedStop[] = []) => [
  day('d0', 0, [stop('a', 'Lisbon', 0)]),
  day('d1', 1, [
    stop('b', 'Sintra', 1, { planned_arrival: '09:30:00', planned_departure: '11:00:00' }),
    stop('c', 'Cascais', 2, { planned_arrival: '12:30:00', planned_departure: '14:00:00' }),
    ...extra,
  ]),
  day('d2', 2, [stop('d', 'Porto', 3)]),
]

const okPlan = (departure = '2027-06-02T10:35:00Z') => ({
  status: 'ok', departure, arrival: '2027-06-02T10:55:00Z', duration_s: 1200, transfers: 0, sources_url: SOURCES,
  parts: [
    { mode: 'transit', from_name: 'Sintra', to_name: 'Cascais', departure, arrival: '2027-06-02T10:55:00Z', duration_s: 1200, line_short_name: '15E', line_name: null, transit_mode: 'tram', headsign: 'Algés' },
  ],
})

let fetchMock: ReturnType<typeof vi.fn>
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  fetchMock = vi.fn(() => Promise.reject(new TypeError('offline')))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await db.clearAll()
})

function answer(respond: () => Response) {
  fetchMock.mockImplementation(async (url: string) =>
    String(url).includes('/transit?') ? respond() : Promise.reject(new TypeError('offline')),
  )
}

async function setup(opts: { transit?: boolean; style?: string; language?: 'en' | 'de'; stored?: CachedTransitPlan; configFails?: boolean; storedConfig?: boolean; zones?: Record<string, string>; laterStop?: boolean } = {}) {
  const later = opts.laterStop ? [stop('e', 'Belem', 4, { planned_arrival: '16:00:00', planned_departure: '17:00:00' })] : []
  await seedItinerary({ ...trip, travel_style: opts.style ?? 'city_trip', vehicle_profile: opts.style === 'road_trip' ? 'car' : null }, 'owner', days(later), [])
  await db.places.toCollection().modify({ timezone: 'Europe/Lisbon' })
  for (const [id, timezone] of Object.entries(opts.zones ?? {})) await db.places.update(id, { timezone })
  if (opts.storedConfig) await db.setMeta(transitConfigMetaKey, { transit_plans: true, transit_sources_url: SOURCES })
  if (opts.stored) await db.setMeta(transitMetaKey(TRIP_ID, 'b', 'c'), opts.stored)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  if (!opts.configFails) client.setQueryData(authConfigQuery.queryKey, { dev_login: false, transit_plans: opts.transit ?? true, transit_sources_url: SOURCES })
  await renderWithI18n(
    <QueryClientProvider client={client}>
      <TodayPage tripId={TRIP_ID} />
    </QueryClientProvider>,
    { language: opts.language },
  )
  return { user: userEvent.setup({ advanceTimers: vi.advanceTimersByTime }) }
}

const planCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/transit?'))
const atOf = (i: number) => new Date(new URL(String(planCalls()[i]![0]), 'http://localhost').searchParams.get('at')!).toISOString()
const nextCard = () => screen.findByRole('region', { name: /Next leg|Nächste Etappe/ }, { timeout: LOCAL_WRITE_TIMEOUT })

describe('TodayPage transit now', () => {
  it('loads the plan for now snapped down to 5 minutes for the next stop pair, with the attribution', async () => {
    vi.setSystemTime(new Date('2027-06-02T10:32:40Z'))
    answer(() => Response.json(okPlan()))
    const { user } = await setup()
    const next = await nextCard()
    expect(planCalls()).toHaveLength(0)
    await user.click(within(next).getByRole('button', { name: 'Transit now' }))
    expect(await within(next).findByTestId('transit-summary')).toHaveTextContent('20 min')
    const url = new URL(String(planCalls()[0]![0]), 'http://localhost')
    expect(url.searchParams.get('from_stop')).toBe('b')
    expect(url.searchParams.get('to_stop')).toBe('c')
    expect(atOf(0)).toBe('2027-06-02T10:30:00.000Z')
    expect(within(next).getByRole('link', { name: 'Transit data: Transitous (opens in a new tab)' })).toHaveAttribute('href', SOURCES)
    expect(within(next).getByRole('link', { name: '© OpenStreetMap contributors (opens in a new tab)' })).toBeInTheDocument()
    expect(within(next).getByRole('link', { name: /Take transit/ })).toBeInTheDocument()
  })

  it('refreshes the plan with the current time', async () => {
    vi.setSystemTime(new Date('2027-06-02T10:30:00Z'))
    answer(() => Response.json(okPlan()))
    const { user } = await setup()
    const next = await nextCard()
    await user.click(within(next).getByRole('button', { name: 'Transit now' }))
    await within(next).findByTestId('transit-summary')
    vi.setSystemTime(new Date('2027-06-02T10:41:00Z'))
    await user.click(within(next).getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(planCalls()).toHaveLength(2))
    expect(atOf(1)).toBe('2027-06-02T10:40:00.000Z')
  })

  it('refetches the same slot on refresh', async () => {
    vi.setSystemTime(new Date('2027-06-02T10:30:00Z'))
    answer(() => Response.json(okPlan()))
    const { user } = await setup()
    const next = await nextCard()
    await user.click(within(next).getByRole('button', { name: 'Transit now' }))
    await within(next).findByTestId('transit-summary')
    await user.click(within(next).getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(planCalls()).toHaveLength(2))
  })

  it('is hidden when the server has no transit plans', async () => {
    vi.setSystemTime(new Date('2027-06-02T10:30:00Z'))
    await setup({ transit: false })
    await screen.findByRole('link', { name: /Take transit/ }, { timeout: LOCAL_WRITE_TIMEOUT })
    expect(screen.queryByRole('button', { name: 'Transit now' })).not.toBeInTheDocument()
  })

  it('is hidden on a road trip even when transit plans are on', async () => {
    vi.setSystemTime(new Date('2027-06-02T10:30:00Z'))
    await setup({ style: 'road_trip' })
    await screen.findByRole('link', { name: /Open in maps/ }, { timeout: LOCAL_WRITE_TIMEOUT })
    expect(screen.queryByRole('button', { name: 'Transit now' })).not.toBeInTheDocument()
  })

  it('shows the stored plan offline, labelled outdated and departed, with loading disabled', async () => {
    vi.setSystemTime(new Date('2027-06-02T10:30:00Z'))
    const stored = { ...okPlan('2027-06-02T08:05:00Z'), at: '2027-06-02T08:00:00.000Z', fetchedAt: '2027-06-02T07:50:00Z' } as CachedTransitPlan
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await setup({ stored })
    const next = await nextCard()
    expect(await within(next).findByTestId('transit-saved', {}, { timeout: LOCAL_WRITE_TIMEOUT })).toHaveTextContent('may be outdated')
    expect(within(next).getByText('This connection has already left.')).toBeInTheDocument()
    expect(within(next).getByRole('button', { name: 'Refresh' })).toBeDisabled()
    expect(within(next).getByRole('link', { name: 'Transit data: Transitous (opens in a new tab)' })).toBeInTheDocument()
  })

  it('shows an error text when the plan cannot be loaded', async () => {
    vi.setSystemTime(new Date('2027-06-02T10:30:00Z'))
    answer(() => Response.json({ code: 'rate_limited', message: 'x' }, { status: 429 }))
    const { user } = await setup()
    const next = await nextCard()
    await user.click(within(next).getByRole('button', { name: 'Transit now' }))
    expect(await within(next).findByRole('alert')).toHaveTextContent('Try again in a minute.')
  })

  it('says no connection found for a no_plan answer', async () => {
    vi.setSystemTime(new Date('2027-06-02T10:30:00Z'))
    answer(() => Response.json({ status: 'no_plan', sources_url: SOURCES }))
    const { user } = await setup()
    const next = await nextCard()
    await user.click(within(next).getByRole('button', { name: 'Transit now' }))
    expect(await within(next).findByText('No connection found')).toBeInTheDocument()
  })

  it('shows the times in the zone of the leg start place, not of today', async () => {
    vi.setSystemTime(new Date('2027-06-02T07:00:00Z')) // Lisbon 08:00: heading to Sintra, coming from yesterday's Lisbon stop in Tokyo here
    answer(() => Response.json(okPlan('2027-06-02T08:05:00Z')))
    const { user } = await setup({ zones: { 'p-a': 'Asia/Tokyo' } })
    const next = await nextCard()
    await user.click(within(next).getByRole('button', { name: 'Transit now' }))
    expect(await within(next).findByTestId('transit-summary')).toHaveTextContent('05:05 PM')
  })

  it('keeps the loaded plan when the clock moves into the next 5-minute slot', async () => {
    vi.setSystemTime(new Date('2027-06-02T10:30:00Z'))
    answer(() => Response.json(okPlan()))
    const { user } = await setup()
    const next = await nextCard()
    await user.click(within(next).getByRole('button', { name: 'Transit now' }))
    await within(next).findByTestId('transit-summary')
    vi.setSystemTime(new Date('2027-06-02T10:36:00Z'))
    act(() => void document.dispatchEvent(new Event('visibilitychange')))
    await new Promise((r) => setTimeout(r, 50))
    expect(within(next).getByTestId('transit-summary')).toBeInTheDocument()
    expect(planCalls()).toHaveLength(1)
  })

  it('resets to Transit now when the next leg changes and sends no request until the next tap (rumbo-vsk.99)', async () => {
    vi.setSystemTime(new Date('2027-06-02T10:32:40Z')) // 11:32 Lisbon: heading to Cascais
    answer(() => Response.json(okPlan()))
    const { user } = await setup({ laterStop: true })
    const next = await nextCard()
    await user.click(within(next).getByRole('button', { name: 'Transit now' }))
    await within(next).findByTestId('transit-summary')
    expect(planCalls()).toHaveLength(1)
    vi.setSystemTime(new Date('2027-06-02T14:32:40Z')) // 15:32 Lisbon: Cascais left, heading to Belem
    act(() => void document.dispatchEvent(new Event('visibilitychange')))
    await waitFor(() => expect(within(screen.getByRole('region', { name: /Next leg/ })).getByRole('button', { name: 'Transit now' })).toBeInTheDocument())
    await new Promise((r) => setTimeout(r, 50))
    expect(planCalls()).toHaveLength(1)
    const card = screen.getByRole('region', { name: /Next leg/ })
    expect(within(card).queryByTestId('transit-summary')).not.toBeInTheDocument()
    await user.click(within(card).getByRole('button', { name: 'Transit now' }))
    await waitFor(() => expect(planCalls()).toHaveLength(2))
    expect(atOf(1)).toBe('2027-06-02T14:30:00.000Z')
    expect(new URL(String(planCalls()[1]![0]), 'http://localhost').searchParams.get('to_stop')).toBe('e')
  })

  it('keeps the stored plan shown offline when the clock ticks or the connection returns', async () => {
    vi.setSystemTime(new Date('2027-06-02T10:30:00Z'))
    const stored = { ...okPlan('2027-06-02T10:35:00Z'), at: '2027-06-02T08:00:00.000Z', fetchedAt: '2027-06-02T07:50:00Z' } as CachedTransitPlan
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await setup({ stored })
    const next = await nextCard()
    await within(next).findByTestId('transit-saved', {}, { timeout: LOCAL_WRITE_TIMEOUT })
    vi.setSystemTime(new Date('2027-06-02T10:36:00Z'))
    act(() => void document.dispatchEvent(new Event('visibilitychange')))
    await new Promise((r) => setTimeout(r, 50))
    expect(within(next).getByTestId('transit-saved')).toBeInTheDocument()
    online.mockReturnValue(true)
    act(() => void window.dispatchEvent(new Event('online')))
    await new Promise((r) => setTimeout(r, 50))
    expect(within(next).getByTestId('transit-saved')).toBeInTheDocument()
    expect(within(next).getByRole('button', { name: 'Refresh' })).toBeEnabled()
  })

  it('cold start with the auth config failing still shows the stored plan with the outdated hint and attribution', async () => {
    vi.setSystemTime(new Date('2027-06-02T10:30:00Z'))
    const stored = { ...okPlan('2027-06-02T10:35:00Z'), at: '2027-06-02T08:00:00.000Z', fetchedAt: '2027-06-02T07:50:00Z' } as CachedTransitPlan
    await setup({ stored, configFails: true, storedConfig: true })
    const next = await nextCard()
    expect(await within(next).findByTestId('transit-saved', {}, { timeout: LOCAL_WRITE_TIMEOUT })).toHaveTextContent('may be outdated')
    expect(within(next).getByRole('link', { name: 'Transit data: Transitous (opens in a new tab)' })).toHaveAttribute('href', SOURCES)
    expect(within(next).getByRole('link', { name: '© OpenStreetMap contributors (opens in a new tab)' })).toBeInTheDocument()
    expect(planCalls()).toHaveLength(0)
  })

  it('renders in German', async () => {
    vi.setSystemTime(new Date('2027-06-02T10:30:00Z'))
    answer(() => Response.json(okPlan()))
    const { user } = await setup({ language: 'de' })
    const next = await nextCard()
    await user.click(within(next).getByRole('button', { name: 'ÖPNV jetzt' }))
    expect(await within(next).findByTestId('transit-summary')).toBeInTheDocument()
    expect(within(next).getByRole('button', { name: 'Aktualisieren' })).toBeInTheDocument()
  })

  it('uses the same German wording as the day view when offline', async () => {
    vi.setSystemTime(new Date('2027-06-02T10:30:00Z'))
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await setup({ language: 'de' })
    const next = await nextCard()
    expect(await within(next).findByText('Benötigt eine Verbindung', {}, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
  })
})
