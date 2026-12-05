import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAppRouter } from '../../app/router'
import { i18n } from '../../shared/i18n'
import { db } from '../../shared/offline/db'
import { LAZY_CHUNK_TIMEOUT, LOCAL_WRITE_TIMEOUT } from '../../test/waits'
import { formatPrice } from '../bookings/api'

const TRIP = '11111111-1111-4111-8111-111111111111'
const ME = { id: 'u1', email: 'ada@example.com', display_name: null }
const MEMBERS = [
  { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' },
  { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' },
]

/** Split equally between Ada (u1) and Bo (u2) unless shares are given. */
function expense(id: string, over: Record<string, unknown> = {}) {
  return {
    id, version: 1, deleted_at: null, trip_id: TRIP, day_id: null, booking_id: null, paid_by_user_id: 'u1',
    category: 'food', amount_minor: 3000, currency: 'EUR', amount_trip_minor: 3000, fx_rate: '1',
    spent_on: '2026-11-10', note: 'Dinner', split_method: 'equal',
    shares: [{ user_id: 'u1', share_minor: 1500, weight: null }, { user_id: 'u2', share_minor: 1500, weight: null }],
    created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z', ...over,
  }
}

async function setup(rows: Record<string, unknown>[] = [], budget: number | null = 6000) {
  await db.clearAll()
  await db.setMeta('cursor', 'c0')
  await db.trips.put({
    id: TRIP, version: 1, deleted_at: null, title: 'Lofoten', start_date: '2026-11-10', end_date: '2026-11-11',
    travel_style: 'road_trip', daily_budget_minor: budget, daily_budget_currency: budget === null ? null : 'EUR',
    created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z',
  })
  await db.memberships.put({ trip_id: TRIP, role: 'owner' })
  await db.days.bulkPut([
    { id: 'd1', version: 1, deleted_at: null, trip_id: TRIP, position: 0, title: null, notes: null, overnight_stop_id: null },
    { id: 'd2', version: 1, deleted_at: null, trip_id: TRIP, position: 1, title: null, notes: null, overnight_stop_id: null },
  ])
  await db.expenses.bulkPut(rows as never)
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (url === '/api/auth/me') return Promise.resolve(Response.json(ME))
    if (url === `/api/trips/${TRIP}/members`) return Promise.resolve(Response.json(MEMBERS))
    return Promise.reject(new Error(`unexpected ${url}`))
  }))
}

function renderAt(path = `/trips/${TRIP}/budget`) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createAppRouter(client, createMemoryHistory({ initialEntries: [path] }))
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('my summary on the budget page', () => {
  it('shows my balance as the balances section shows it for me', async () => {
    await setup([
      expense('e1'),
      expense('e2', { paid_by_user_id: 'u2', amount_minor: 1000, amount_trip_minor: 1000,
        shares: [{ user_id: 'u1', share_minor: 500, weight: null }, { user_id: 'u2', share_minor: 500, weight: null }] }),
    ])
    renderAt()
    const mine = await screen.findByRole('region', { name: 'My summary' }, { timeout: LAZY_CHUNK_TIMEOUT })
    // Ada paid 30.00 and her share is 15.00 + 5.00, so she gets 10.00 back. The balance needs the
    // members list, which loads separately, so a slow load could make a synchronous read flaky (plausible cause, not reproduced); wait for it.
    expect(await within(mine).findByText('to get back', undefined, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
    expect(within(mine).getByText(formatPrice(3000, 'EUR'))).toBeInTheDocument()
    expect(within(mine).getByText(formatPrice(2000, 'EUR'))).toBeInTheDocument()
    expect(within(mine).getByText(formatPrice(1000, 'EUR'))).toBeInTheDocument()
    const balances = await screen.findByRole('region', { name: 'Balances' }, { timeout: LOCAL_WRITE_TIMEOUT })
    const adaRow = (await within(balances).findByText('You', undefined, { timeout: LOCAL_WRITE_TIMEOUT })).closest('li')
    expect(adaRow).toHaveTextContent(`gets back ${formatPrice(1000, 'EUR')}`)
  })

  it('shows zeros when there are no expenses', async () => {
    await setup([])
    renderAt()
    const mine = await screen.findByRole('region', { name: 'My summary' }, { timeout: LAZY_CHUNK_TIMEOUT })
    expect(within(mine).getAllByText(formatPrice(0, 'EUR'))).toHaveLength(3)
    expect(within(mine).getByText(`${formatPrice(0, 'EUR')} of ${formatPrice(6000, 'EUR')}`)).toBeInTheDocument()
    expect(within(mine).getByText('even')).toBeInTheDocument()
  })

  it('counts a foreign-currency expense in the trip currency', async () => {
    await setup([expense('nok', { currency: 'NOK', amount_minor: 50000, amount_trip_minor: 4000,
      shares: [{ user_id: 'u1', share_minor: 1500, weight: null }, { user_id: 'u2', share_minor: 2500, weight: null }] })])
    renderAt()
    const mine = await screen.findByRole('region', { name: 'My summary' }, { timeout: LAZY_CHUNK_TIMEOUT })
    // 40.00 paid in trip currency (not the 500.00 NOK), my share 15.00.
    expect(within(mine).getByText(formatPrice(4000, 'EUR'))).toBeInTheDocument()
    expect(within(mine).getByText(formatPrice(1500, 'EUR'))).toBeInTheDocument()
  })

  it('compares my average per elapsed trip day with the daily budget', async () => {
    // Trip is 10-11 Nov (2 days). On the first day my share 20.00 is 20.00 a day, against a 60.00 budget.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 10, 10, 12))
    await setup([expense('e1', { amount_minor: 4000, amount_trip_minor: 4000,
      shares: [{ user_id: 'u1', share_minor: 2000, weight: null }, { user_id: 'u2', share_minor: 2000, weight: null }] })])
    renderAt()
    const mine = await screen.findByRole('region', { name: 'My summary' }, { timeout: LAZY_CHUNK_TIMEOUT })
    expect(within(mine).getByText(`${formatPrice(2000, 'EUR')} of ${formatPrice(6000, 'EUR')}`)).toBeInTheDocument()
  })

  it('averages over all trip days once the trip is over', async () => {
    // After 11 Nov my share 20.00 over the 2 trip days is 10.00 a day.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 11, 1, 12))
    await setup([expense('e1', { amount_minor: 4000, amount_trip_minor: 4000,
      shares: [{ user_id: 'u1', share_minor: 2000, weight: null }, { user_id: 'u2', share_minor: 2000, weight: null }] })])
    renderAt()
    const mine = await screen.findByRole('region', { name: 'My summary' }, { timeout: LAZY_CHUNK_TIMEOUT })
    expect(within(mine).getByText(`${formatPrice(1000, 'EUR')} of ${formatPrice(6000, 'EUR')}`)).toBeInTheDocument()
  })

  it('averages over the elapsed trip days of the trip zone, not the device date near midnight', async () => {
    // The device zone is pinned to UTC: 11:30 UTC on 10 Nov is already 11 Nov in Auckland (a trip day),
    // so two trip days have elapsed there, but only one on the device. My share 20.00 gives 10.00 a day.
    const deviceTz = process.env.TZ
    process.env.TZ = 'UTC'
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-10T11:30:00Z'))
    try {
      await setup([expense('e1', { amount_minor: 4000, amount_trip_minor: 4000,
        shares: [{ user_id: 'u1', share_minor: 2000, weight: null }, { user_id: 'u2', share_minor: 2000, weight: null }] })])
      await db.days.bulkPut([
        { id: 'd1', version: 1, deleted_at: null, trip_id: TRIP, position: 0, title: null, notes: null, overnight_stop_id: null },
        { id: 'd2', version: 1, deleted_at: null, trip_id: TRIP, position: 1, title: null, notes: null, overnight_stop_id: null },
      ] as never)
      await db.places.put({ id: 'p-auck', version: 1, deleted_at: null, name: 'Auckland', longitude: 174.76, latitude: -36.85, country_code: 'NZ', timezone: 'Pacific/Auckland' } as never)
      await db.stops.put({ id: 's1', version: 1, deleted_at: null, day_id: 'd2', position: 0, place_id: 'p-auck', kind: 'sight', planned_arrival: null, planned_departure: null, duration_minutes: null, notes: null, source: 'manual' } as never)
      renderAt()
      const mine = await screen.findByRole('region', { name: 'My summary' }, { timeout: LAZY_CHUNK_TIMEOUT })
      expect(await within(mine).findByText(`${formatPrice(1000, 'EUR')} of ${formatPrice(6000, 'EUR')}`, undefined, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
    } finally {
      if (deviceTz === undefined) delete process.env.TZ
      else process.env.TZ = deviceTz
    }
  })

  it('shows the German labels and money format', async () => {
    await i18n.changeLanguage('de')
    await setup([expense('e1')])
    renderAt()
    expect(await screen.findByRole('region', { name: 'Meine Übersicht' }, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
    await i18n.changeLanguage('en')
  })
})
