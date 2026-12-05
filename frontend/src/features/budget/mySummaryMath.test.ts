import { describe, expect, it } from 'vitest'
import type { Expense } from './api'
import { computeBalances, flowsFromExpenses } from './balances'
import { mySummary } from './mySummaryMath'

const ME = 'u1'
const MEMBERS = ['u1', 'u2', 'u3']

function expense(over: Record<string, unknown>): Expense {
  return {
    id: 'e', version: 1, deleted_at: null, trip_id: 't', day_id: null, booking_id: null, paid_by_user_id: 'u1',
    category: 'food', amount_minor: 3000, currency: 'EUR', amount_trip_minor: 3000, fx_rate: '1',
    spent_on: '2026-11-10', note: null, split_method: 'equal',
    shares: [
      { user_id: 'u1', share_minor: 1000, weight: null },
      { user_id: 'u2', share_minor: 1000, weight: null },
      { user_id: 'u3', share_minor: 1000, weight: null },
    ],
    created_at: '2026-11-09T10:00:00Z', ...over,
  } as unknown as Expense
}

// Default: the trip (2 days from 10 Nov) is over, so every trip day counts.
const summary = (expenses: Expense[], over: Partial<Parameters<typeof mySummary>[0]> = {}) =>
  mySummary({ me: ME, members: MEMBERS, expenses, settlements: [], tripStart: '2026-11-10', dayCount: 2, today: '2026-12-01', ...over })

describe('mySummary', () => {
  it('is all zeros without expenses', () => {
    expect(summary([])).toEqual({ paidMinor: 0, shareMinor: 0, balanceMinor: 0, averageDailyMinor: 0 })
  })

  it('counts what I paid, my share and my balance of split expenses', () => {
    const expenses = [
      expense({ id: 'e1' }),
      expense({
        id: 'e2', paid_by_user_id: 'u2', amount_minor: 1500, amount_trip_minor: 1500,
        shares: [{ user_id: 'u1', share_minor: 750, weight: null }, { user_id: 'u2', share_minor: 750, weight: null }],
      }),
    ]
    expect(summary(expenses)).toMatchObject({ paidMinor: 3000, shareMinor: 1750, balanceMinor: 1250 })
  })

  it('equals my balance from computeBalances for the same data, settlements included', () => {
    const expenses = [expense({ id: 'e1' }), expense({ id: 'e2', paid_by_user_id: 'u2' })]
    const settlements = [{ from_user_id: 'u2', to_user_id: 'u1', amount_minor: 500 }]
    const { flows } = flowsFromExpenses(expenses)
    const balances = computeBalances(MEMBERS, flows, settlements.map((s) => ({ from: s.from_user_id, to: s.to_user_id, amount: s.amount_minor })))
    const got = summary(expenses, { settlements })
    expect(got.balanceMinor).toBe(balances[ME])
    expect(got.balanceMinor).toBe(500)
  })

  it('leaves personal expenses that are not split out', () => {
    expect(summary([expense({ split_method: 'none', shares: [], amount_minor: 9000, amount_trip_minor: 9000 })])).toMatchObject({
      paidMinor: 0,
      shareMinor: 0,
      balanceMinor: 0,
    })
  })

  it('uses the trip-currency amount of a foreign expense and leaves unconverted ones out', () => {
    const expenses = [
      expense({
        id: 'nok', currency: 'NOK', amount_minor: 50000, amount_trip_minor: 4000,
        shares: [{ user_id: 'u1', share_minor: 2000, weight: null }, { user_id: 'u2', share_minor: 2000, weight: null }],
        paid_by_user_id: 'u1',
      }),
      expense({ id: 'waiting', currency: 'NOK', amount_trip_minor: null, shares: [{ user_id: 'u1', share_minor: null, weight: null }] }),
    ]
    expect(summary(expenses)).toMatchObject({ paidMinor: 4000, shareMinor: 2000, balanceMinor: 2000 })
  })

  it('averages my share over all trip days once the trip is over', () => {
    expect(summary([expense({})], { dayCount: 3 }).averageDailyMinor).toBe(333)
  })

  it('averages over the days elapsed so far mid-trip (day 2 of 10)', () => {
    expect(summary([expense({})], { dayCount: 10, today: '2026-11-11' }).averageDailyMinor).toBe(500)
  })

  it('counts today as the first elapsed trip day', () => {
    expect(summary([expense({})], { dayCount: 10, today: '2026-11-10' }).averageDailyMinor).toBe(1000)
  })

  it('has no daily average before the trip has started', () => {
    expect(summary([expense({})], { dayCount: 10, today: '2026-11-09' }).averageDailyMinor).toBeNull()
  })

  it('has no daily average when the trip has no days', () => {
    expect(summary([expense({})], { dayCount: 0 }).averageDailyMinor).toBeNull()
  })

  it('has no daily average without a trip start date', () => {
    expect(summary([expense({})], { tripStart: null }).averageDailyMinor).toBeNull()
  })
})

describe('mySummary with a spread hotel', () => {
  const hotel = { id: 'b1', type: 'accommodation', starts_at: '2026-11-10T14:00:00Z', ends_at: '2026-11-13T09:00:00Z', timezone: 'Europe/Lisbon' }
  const stay = expense({
    id: 'h', booking_id: 'b1', amount_minor: 30000, amount_trip_minor: 30000,
    shares: [{ user_id: 'u1', share_minor: 30000, weight: null }],
  })

  it('leaves paid, share and balance whole', () => {
    expect(summary([stay], { bookings: [hotel], today: '2026-11-10', dayCount: 3 })).toMatchObject({ paidMinor: 30000, shareMinor: 30000 })
  })

  it('counts only the nights up to today in the average', () => {
    expect(summary([stay], { bookings: [hotel], today: '2026-11-10', dayCount: 3 }).averageDailyMinor).toBe(10000)
    expect(summary([stay], { bookings: [hotel], today: '2026-11-11', dayCount: 3 }).averageDailyMinor).toBe(10000)
    expect(summary([stay], { bookings: [hotel], today: '2026-12-01', dayCount: 3 }).averageDailyMinor).toBe(10000)
  })

  it('counts the whole amount without bookings (unlinked behaviour)', () => {
    expect(summary([stay], { today: '2026-11-10', dayCount: 3 }).averageDailyMinor).toBe(30000)
  })
})
