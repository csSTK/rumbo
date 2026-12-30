import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAppRouter } from '../../../app/router'
import { db } from '../../../shared/offline/db'
import { membersKey } from '../members/storedMembers'
import type { Day } from '../api'
import { TodaySpending } from './TodaySpending'

const TRIP = '11111111-1111-4111-8111-111111111111'
const DATE = '2026-11-10'
const ME = { id: 'u1', email: 'ada@example.com', display_name: null }
const MEMBERS = [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }]
type Role = 'owner' | 'editor' | 'viewer'
const day = { id: 'd1', trip_id: TRIP, position: 0, stops: [] } as unknown as Day

function expense(id: string, over: Record<string, unknown> = {}) {
  return {
    id, version: 1, deleted_at: null, trip_id: TRIP, day_id: null, booking_id: null, paid_by_user_id: 'u1',
    category: 'food', amount_minor: 4200, currency: 'EUR', amount_trip_minor: 4200, fx_rate: '1',
    spent_on: DATE, note: 'Dinner', split_method: 'none', shares: [],
    created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z', ...over,
  }
}

async function setup(role: Role, rows: Record<string, unknown>[] = [], budget: number | null = 6000, budgetCurrency = 'EUR') {
  await db.clearAll()
  await db.setMeta('cursor', 'c0')
  await db.trips.put({
    id: TRIP, version: 1, deleted_at: null, title: 'Lofoten', start_date: DATE, end_date: '2026-11-12',
    travel_style: 'road_trip', daily_budget_minor: budget, currency: 'EUR', daily_budget_currency: budget === null ? null : budgetCurrency,
    created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z',
  } as never)
  await db.memberships.put({ trip_id: TRIP, role })
  await db.days.bulkPut([
    { id: 'd1', version: 1, deleted_at: null, trip_id: TRIP, position: 0, title: null, notes: null, overnight_stop_id: null },
  ] as never)
  await db.expenses.bulkPut(rows as never)
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (url === '/api/auth/me') return Promise.resolve(Response.json(ME))
    if (url === `/api/trips/${TRIP}/members`) return Promise.resolve(Response.json(MEMBERS))
    return Promise.reject(new Error(`unexpected ${url}`))
  }))
}

function wrap(node: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return <QueryClientProvider client={client}>{node}</QueryClientProvider>
}
const renderIt = () => render(wrap(<TodaySpending tripId={TRIP} day={day} date={DATE} timeZone="Europe/Oslo" />))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('TodaySpending', () => {
  it('shows spent today vs the daily budget', async () => {
    await setup('owner', [expense('e1'), expense('e2', { amount_minor: 1000, amount_trip_minor: 1000 }), expense('e3', { spent_on: '2026-11-11' })])
    renderIt()
    const section = await screen.findByRole('region', { name: "Today's spending" })
    expect(await within(section).findByText(/52.*of.*60/)).toBeInTheDocument()
    expect(within(section).queryByText(/over budget/i)).not.toBeInTheDocument()
  })

  it('shows only the spend, no limit, when the budget is in another currency than the trip', async () => {
    await setup('owner', [expense('e1', { amount_minor: 10000, amount_trip_minor: 10000 })], 6000, 'USD')
    renderIt()
    const section = await screen.findByRole('region', { name: "Today's spending" })
    expect(await within(section).findByText(/100/)).toBeInTheDocument()
    expect(within(section).queryByText(/of/)).not.toBeInTheDocument()
    expect(within(section).queryByText(/over budget/i)).not.toBeInTheDocument()
  })

  const RATE = { from_currency: 'USD', to_currency: 'EUR', rate: '0.8', rate_date: '2026-11-06' }

  it('compares with the budget converted at the ECB rate, marked approximate', async () => {
    await setup('owner', [expense('e1', { amount_minor: 1000, amount_trip_minor: 1000 })], 6000, 'USD')
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === `/api/trips/${TRIP}/budget-rate`) return Promise.resolve(Response.json(RATE))
      if (url === '/api/auth/me') return Promise.resolve(Response.json(ME))
      return Promise.reject(new Error(`unexpected ${url}`))
    }))
    renderIt()
    const section = await screen.findByRole('region', { name: "Today's spending" })
    expect(await within(section).findByText(/10.*of ≈.*48/)).toBeInTheDocument()
    expect(await db.getMeta(`budget-rate:${TRIP}`)).toEqual(RATE)
  })

  it('uses the rate kept on the device while offline', async () => {
    await setup('owner', [expense('e1', { amount_minor: 1000, amount_trip_minor: 1000 })], 6000, 'USD')
    await db.setMeta(`budget-rate:${TRIP}`, RATE)
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))))
    renderIt()
    const section = await screen.findByRole('region', { name: "Today's spending" })
    expect(await within(section).findByText(/10.*of ≈.*48/)).toBeInTheDocument()
  })

  it('ignores a kept rate of another pair of currencies', async () => {
    await setup('owner', [expense('e1', { amount_minor: 1000, amount_trip_minor: 1000 })], 6000, 'USD')
    await db.setMeta(`budget-rate:${TRIP}`, { ...RATE, from_currency: 'GBP' })
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))))
    renderIt()
    const section = await screen.findByRole('region', { name: "Today's spending" })
    expect(await within(section).findByText(/10/)).toBeInTheDocument()
    expect(within(section).queryByText(/of/)).not.toBeInTheDocument()
  })

  const TWO = [...MEMBERS, { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' }]
  // The member list comes from the device (TripShell stores it); no network here.
  const stubMembers = (list: unknown[]) => db.setMeta(membersKey(TRIP), list)

  it('compares today with the budget times the members joining today', async () => {
    await setup('owner', [expense('e1')])
    await stubMembers(TWO)
    renderIt()
    const section = await screen.findByRole('region', { name: "Today's spending" })
    expect(await within(section).findByText(/42.*of.*120/)).toBeInTheDocument()
  })

  it('never shows a one-person limit or over budget on any render of a two-member trip', async () => {
    await setup('owner', [expense('e1', { amount_minor: 10000, amount_trip_minor: 10000 })])
    await stubMembers(TWO)
    const seen: string[] = []
    const observer = new MutationObserver(() => seen.push(document.body.textContent ?? ''))
    observer.observe(document.body, { childList: true, subtree: true, characterData: true })
    renderIt()
    await screen.findByText(/100.*of.*120/)
    observer.disconnect()
    expect(seen.filter((text) => /of.*60|over budget/i.test(text))).toEqual([])
  })

  it('leaves out members who are absent today', async () => {
    await setup('owner', [expense('e1')])
    await stubMembers(TWO)
    await db.day_absences.put({ id: 'a1', version: 1, deleted_at: null, trip_id: TRIP, day_id: 'd1', user_id: 'u2' } as never)
    renderIt()
    const section = await screen.findByRole('region', { name: "Today's spending" })
    await waitFor(() => expect(within(section).getByText(/42.*of.*60/)).toBeInTheDocument())
  })

  it('shows only the spend when nobody joins today', async () => {
    await setup('owner', [expense('e1')])
    await stubMembers(TWO)
    await db.day_absences.bulkPut([
      { id: 'a1', version: 1, deleted_at: null, trip_id: TRIP, day_id: 'd1', user_id: 'u1' },
      { id: 'a2', version: 1, deleted_at: null, trip_id: TRIP, day_id: 'd1', user_id: 'u2' },
    ] as never)
    renderIt()
    const section = await screen.findByRole('region', { name: "Today's spending" })
    await waitFor(() => expect(within(section).queryByText(/ of /)).not.toBeInTheDocument())
    expect(within(section).getByText(/42/)).toBeInTheDocument()
    expect(within(section).queryByText(/over budget/i)).not.toBeInTheDocument()
  })

  it('uses the synced trip currency, not the daily budget or the home currency', async () => {
    await setup('owner', [expense('e1')], null)
    await db.trips.update(TRIP, { currency: 'USD' } as never)
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/auth/me') return Promise.resolve(Response.json({ ...ME, home_currency: 'GBP' }))
      if (url === `/api/trips/${TRIP}/members`) return Promise.resolve(Response.json(MEMBERS))
      return Promise.reject(new Error(`unexpected ${url}`))
    }))
    renderIt()
    const section = await screen.findByRole('region', { name: "Today's spending" })
    expect(await within(section).findByText(/\$\s*42/)).toBeInTheDocument()
  })

  it('falls back to the daily budget currency, then home, for a trip row without a currency', async () => {
    await setup('owner', [expense('e1')], 6000)
    await db.trips.update(TRIP, { currency: '', daily_budget_currency: 'USD' } as never)
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/auth/me') return Promise.resolve(Response.json({ ...ME, home_currency: 'EUR' }))
      if (url === `/api/trips/${TRIP}/members`) return Promise.resolve(Response.json(MEMBERS))
      return Promise.reject(new Error(`unexpected ${url}`))
    }))
    renderIt()
    const section = await screen.findByRole('region', { name: "Today's spending" })
    expect(await within(section).findByText(/\$\s*42/)).toBeInTheDocument()
  })

  it('shows the same spent/budget text as the budget screen for that day', async () => {
    await setup('owner', [expense('e1'), expense('e2', { amount_minor: 1000, amount_trip_minor: 1000 })])
    renderIt()
    const today = await within(await screen.findByRole('region', { name: "Today's spending" })).findByText(/of/)
    const todayText = today.textContent
    cleanup()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const router = createAppRouter(client, createMemoryHistory({ initialEntries: [`/trips/${TRIP}/budget`] }))
    render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>)
    const group = await screen.findByRole('region', { name: /^Day 1/ })
    expect((await within(group).findByText(/of/)).textContent).toBe(todayText)
  })

  it('marks over budget with the danger chip', async () => {
    await setup('owner', [expense('e1', { amount_minor: 7000, amount_trip_minor: 7000 })])
    renderIt()
    const over = await screen.findByText(/over budget/i)
    expect(over.closest('.today__spend--over')).not.toBeNull()
  })

  it('shows just the spent amount without a budget', async () => {
    await setup('owner', [expense('e1')], null)
    renderIt()
    const section = await screen.findByRole('region', { name: "Today's spending" })
    expect(await within(section).findByText(/42/)).toBeInTheDocument()
    expect(within(section).queryByText(/ of /)).not.toBeInTheDocument()
  })

  it('leaves unconverted foreign expenses out of the total and says so, like the budget screen', async () => {
    await setup('owner', [expense('e1'), expense('e2', { currency: 'NOK', amount_minor: 50000, amount_trip_minor: null })])
    renderIt()
    const section = await screen.findByRole('region', { name: "Today's spending" })
    expect(await within(section).findByText(/42.*of.*60/)).toBeInTheDocument()
    expect(within(section).getByText('Some amounts are converted after sync.')).toBeInTheDocument()
  })

  it('shows zero spent with no expenses today', async () => {
    await setup('owner', [])
    renderIt()
    expect(await screen.findByText(/0.*of.*60/)).toBeInTheDocument()
  })

  it('hides Add expense from viewers', async () => {
    await setup('viewer', [expense('e1')])
    renderIt()
    await screen.findByText(/42.*of.*60/)
    expect(screen.queryByRole('button', { name: 'Add expense' })).not.toBeInTheDocument()
  })

  it("opens the add sheet with today's date", async () => {
    await setup('editor', [])
    renderIt()
    await userEvent.click(await screen.findByRole('button', { name: 'Add expense' }))
    const dateInput = await screen.findByLabelText(/date/i)
    await waitFor(() => expect(dateInput).toHaveValue(DATE))
  })
})
