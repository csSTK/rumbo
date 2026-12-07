import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { syncEngine } from '../../shared/offline/instance'
import { renderWithI18n } from '../../test/renderWithI18n'
import { LOCAL_WRITE_TIMEOUT } from '../../test/waits'
import { authConfigQuery } from '../auth/api'
import { noteRecompute } from './routingStatus'
import { seedItinerary, type SeedStop } from './testSeed'
import { TodayPage } from './TodayPage'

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
const stop = (id: string, name: string, position: number): SeedStop => ({
  id, position, place_id: `p-${id}`,
  place: { id: `p-${id}`, name, longitude: -9.1 - position, latitude: 38.7 + position, country_code: 'PT' },
  kind: 'sight', planned_arrival: null, planned_departure: null, duration_minutes: null, notes: null,
  source: 'manual', version: 1,
})
const days = [
  { id: 'd1', trip_id: TRIP_ID, position: 1, title: null, notes: null, overnight_stop_id: null, version: 1, stops: [stop('b', 'Sintra', 1), stop('c', 'Cascais', 2)] },
]

let fetchMock: ReturnType<typeof vi.fn>
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2027-06-02T10:00:00Z'))
  vi.spyOn(syncEngine, 'syncNow').mockResolvedValue('ok')
})
afterEach(async () => {
  noteRecompute(TRIP_ID)
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await db.clearAll()
})

async function show(recompute: Response, language: 'en' | 'de' = 'en', role: 'owner' | 'viewer' = 'owner') {
  fetchMock = vi.fn(async (url: string) =>
    String(url).endsWith('/legs/recompute') ? recompute : Promise.reject(new TypeError('offline')),
  )
  vi.stubGlobal('fetch', fetchMock)
  await seedItinerary(trip, role, days, [])
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  client.setQueryData(authConfigQuery.queryKey, { dev_login: false, transit_plans: false, transit_sources_url: '' })
  await renderWithI18n(
    <QueryClientProvider client={client}><TodayPage tripId={TRIP_ID} /></QueryClientProvider>,
    { language },
  )
  return screen.findByRole('region', { name: /Next leg|Nächste Etappe/ }, { timeout: LOCAL_WRITE_TIMEOUT })
}

describe('TodayPage routing failure', () => {
  it('says routing is unavailable when the provider failed', async () => {
    const next = await show(Response.json({ code: 'routing_unavailable', message: 'x' }, { status: 502 }))
    await vi.waitFor(() => expect(next).toHaveTextContent('Routing unavailable'))
    expect(next).not.toHaveTextContent('Drive time not available yet')
  })

  it('says it in German', async () => {
    const next = await show(Response.json({ code: 'routing_unavailable', message: 'x' }, { status: 502 }), 'de')
    await vi.waitFor(() => expect(next).toHaveTextContent('Routing nicht verfügbar'))
  })

  it('keeps the current text for other failures', async () => {
    const next = await show(Response.json({ code: 'rate_limited', message: 'x' }, { status: 429 }))
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/legs/recompute'))).toBe(true))
    expect(next).toHaveTextContent('Drive time not available yet')
    expect(next).not.toHaveTextContent('Routing unavailable')
  })

  const recomputeCalls = () => fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/legs/recompute')).length

  it('offers Retry for editors, which asks the server again', async () => {
    const next = await show(Response.json({ code: 'routing_unavailable', message: 'x' }, { status: 502 }))
    const retry = await screen.findByRole('button', { name: 'Retry' })
    expect(next).toContainElement(retry)
    const before = recomputeCalls()
    await userEvent.click(retry)
    await waitFor(() => expect(recomputeCalls()).toBeGreaterThan(before))
  })

  it('offers no Retry to viewers', async () => {
    const next = await show(Response.json({ code: 'routing_unavailable', message: 'x' }, { status: 502 }), 'en', 'viewer')
    expect(next).toHaveTextContent('Drive time not available yet')
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })

  it('has no Retry when the provider did not fail', async () => {
    await show(Response.json({ code: 'rate_limited', message: 'x' }, { status: 429 }))
    await vi.waitFor(() => expect(recomputeCalls()).toBeGreaterThan(0))
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
  })
})
