import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAppRouter } from '../../app/router'
import { i18n } from '../../shared/i18n'
import { db } from '../../shared/offline/db'
import { LAZY_CHUNK_TIMEOUT } from '../../test/waits'
// Tests with a scoped wait get a per-test budget of twice the largest wait (Vitest's default cap is 5 s), so the wait's own error surfaces.
import { categoryLabel } from './api'
import { dailySpendLabel, groupExpenses } from './summary'
import type { Expense } from './api'

const TRIP = '11111111-1111-4111-8111-111111111111'
const ME = { id: 'u1', email: 'ada@example.com', display_name: null }
const MEMBERS = [
  { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' },
  { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' },
]

const expense = (id: string, over: Record<string, unknown> = {}) => ({
  id, version: 1, deleted_at: null, trip_id: TRIP, day_id: null, booking_id: null, paid_by_user_id: 'u1',
  category: 'food', amount_minor: 4200, currency: 'EUR', amount_trip_minor: 4200, fx_rate: '1',
  spent_on: '2026-11-10', note: 'Dinner', split_method: 'equal',
  shares: [{ user_id: 'u1', share_minor: 2100, weight: null }, { user_id: 'u2', share_minor: 2100, weight: null }],
  created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z', ...over,
})

afterEach(() => {
  vi.unstubAllGlobals()
})

async function renderBudget(rows: Record<string, unknown>[]) {
  await db.clearAll()
  await db.setMeta('cursor', 'c0')
  await db.trips.put({
    id: TRIP, version: 1, deleted_at: null, title: 'Lofoten', start_date: '2026-11-10', end_date: '2026-11-12',
    travel_style: 'road_trip', daily_budget_minor: 6000, daily_budget_currency: 'EUR',
    created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z',
  })
  await db.memberships.put({ trip_id: TRIP, role: 'owner' })
  await db.days.put({ id: 'd1', version: 1, deleted_at: null, trip_id: TRIP, position: 0, title: null, notes: null, overnight_stop_id: null })
  await db.expenses.bulkPut(rows as never)
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (url === '/api/auth/me') return Promise.resolve(Response.json(ME))
    if (url === `/api/trips/${TRIP}/members`) return Promise.resolve(Response.json(MEMBERS))
    return Promise.reject(new Error(`unexpected ${url}`))
  }))
  await i18n.changeLanguage('de')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createAppRouter(client, createMemoryHistory({ initialEntries: [`/trips/${TRIP}/budget`] }))
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
}

describe('budget in German', () => {
  it('translates the screen, categories, day label and formats money and dates for de', async () => {
    await renderBudget([expense('e1')])
    expect(await screen.findByRole('heading', { name: 'Budget' })).toBeInTheDocument()
    // First render of the file: the day list waits for the Dexie read, so it gets the longer budget.
    const day = await screen.findByRole('region', { name: /^Tag 1 · / }, { timeout: LAZY_CHUNK_TIMEOUT })
    expect(within(day).getByText('Essen')).toBeInTheDocument()
    expect(await within(day).findByText(/42,00.*von.*120,00/)).toBeInTheDocument()
    expect(screen.getByText(/Tagesbudget pro Person/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Ausgabe hinzufügen' })).toBeInTheDocument()
    expect(screen.getByText(/Ausgegeben/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Dinner bearbeiten' })).toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('translates balances and the settle-up list, and formats the settlement date', async () => {
    await renderBudget([expense('e1')])
    // The balances render after the settlements read from Dexie and the members fetch: the first wait for them gets the longer budget.
    expect(await screen.findByRole('heading', { name: 'Salden' }, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
    // Names (members fetch) and amounts (Dexie read) fill in after the heading: wait for a name-based line before the checks below.
    await screen.findByText('Bo zahlt dir', {}, { timeout: LAZY_CHUNK_TIMEOUT })
    expect(screen.getByText('bekommt 21,00', { exact: false })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Ausgleichen' })).toBeInTheDocument()
    expect(screen.getByText('Bo zahlt dir')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Als ausgeglichen markieren: Bo zahlt dir' })).toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)

  it('shows the empty state in German', async () => {
    await renderBudget([])
    expect(await screen.findByText('Noch keine Ausgaben.')).toBeInTheDocument()
  })
})

const exp = (over: Partial<Expense> = {}): Expense => ({
  id: 'a', version: 1, trip_id: 't', day_id: null, booking_id: null, paid_by_user_id: 'u1', category: 'food',
  amount_minor: 1000, currency: 'EUR', amount_trip_minor: 1000, fx_rate: '1', spent_on: '2026-11-10', note: null,
  split_method: 'none', shares: [], ...over,
})

describe('budget helpers in German', () => {
  it('labels days, categories and the daily spend in de', async () => {
    await i18n.changeLanguage('de')
    expect(groupExpenses([exp()], 1, '2026-11-10')[0].label).toMatch(/^Tag 1 · /)
    expect(categoryLabel('accommodation')).toBe('Unterkunft')
    expect(categoryLabel('mystery')).toBe('mystery')
    expect(dailySpendLabel(4200, 6000, 'EUR').text).toMatch(/42,00.*von.*60,00/)
  })
})

describe('fuel estimate in German', () => {
  it('labels the estimate and formats distance, quantity and amounts for de', async () => {
    await renderBudget([])
    await db.trips.update(TRIP, {
      currency: 'EUR', vehicle_profile: 'car', fuel_consumption_per_100: '7.00', fuel_price: '1.7890',
      fuel_price_currency: 'NOK', fuel_price_trip: '1.7890', fuel_price_rate_date: '2026-11-09',
    } as never)
    const row = (id: string, extra: Record<string, unknown>) => ({ id, version: 1, deleted_at: null, ...extra })
    await db.places.bulkPut([row('p1', { name: 'A', longitude: 0, latitude: 0, country_code: 'PT' }), row('p2', { name: 'B', longitude: 1, latitude: 1, country_code: 'PT' })] as never)
    await db.stops.bulkPut([row('s1', { day_id: 'd1', place_id: 'p1', position: 0 }), row('s2', { day_id: 'd1', place_id: 'p2', position: 1 })] as never)
    await db.route_legs.put(row('l1', { trip_id: TRIP, from_stop_id: 's1', to_stop_id: 's2', distance_m: 100_000 }) as never)
    // The region shows before the live query has the new leg, and the estimate replaces it: wait for the value, re-querying the region.
    const estimateRegion = () => screen.getByRole('region', { name: 'Spritkosten (Schätzung)' })
    await waitFor(() => expect(within(estimateRegion()).getAllByText(/7 l/).length).toBeGreaterThan(0))
    const section = estimateRegion()
    expect(within(section).getAllByText(/12,52/).length).toBeGreaterThan(0)
    expect(within(section).getByText(/Kurs vom 09\.11\.2026/)).toBeInTheDocument()
    expect(within(section).getByText('Schätzung')).toBeInTheDocument()
    await db.route_legs.clear()
    expect(await screen.findByText(/Strecken zwischen deinen Stopps berechnet/)).toBeInTheDocument()
  })
})
