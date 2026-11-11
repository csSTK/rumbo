import { describe, expect, it } from 'vitest'
import { dailySpendLabel, groupExpenses, totalSpent } from './summary'
import type { Expense } from './api'

function exp(id: string, over: Partial<Expense> = {}): Expense {
  return {
    id, version: 1, trip_id: 't', day_id: null, booking_id: null, paid_by_user_id: 'u1', category: 'food',
    amount_minor: 1000, currency: 'EUR', amount_trip_minor: 1000, fx_rate: '1', spent_on: '2026-11-10', note: null,
    split_method: 'none', shares: [], ...over,
  }
}

describe('groupExpenses', () => {
  it('groups by spent_on, labels trip days, sums the trip-currency amounts per day', () => {
    const groups = groupExpenses(
      [exp('a'), exp('b', { amount_trip_minor: 250 }), exp('c', { spent_on: '2026-11-12' }), exp('d', { spent_on: '2026-11-20' })],
      3,
      '2026-11-10',
    )
    expect(groups.map((g) => g.key)).toEqual(['2026-11-10', '2026-11-12', '2026-11-20'])
    expect(groups[0].label).toMatch(/^Day 1 · /)
    expect(groups[1].label).toMatch(/^Day 3 · /)
    expect(groups[2].label).not.toMatch(/^Day/)
    expect(groups.map((g) => g.tripDay)).toEqual([true, true, false])
    expect(groups[0].spentMinor).toBe(1250)
    expect(groups[0].expenses.map((e) => e.id)).toEqual(['a', 'b'])
  })

  it('leaves expenses without a converted amount out of the sum and flags the group', () => {
    const [group] = groupExpenses([exp('a'), exp('b', { currency: 'NOK', amount_trip_minor: null })], 1, null)
    expect(group.spentMinor).toBe(1000)
    expect(group.unconverted).toBe(1)
  })
})

describe('totals', () => {
  it('totalSpent sums known trip-currency amounts', () => {
    expect(totalSpent([exp('a'), exp('b', { amount_trip_minor: null }), exp('c', { amount_trip_minor: 5 })])).toBe(1005)
  })

  it('dailySpendLabel shows "spent of budget" and whether it is over', () => {
    expect(dailySpendLabel(4200, 6000, 'EUR')).toEqual({ text: expect.stringMatching(/42.*of.*60/), over: false })
    expect(dailySpendLabel(6100, 6000, 'EUR').over).toBe(true)
    expect(dailySpendLabel(4200, null, 'EUR')).toEqual({ text: expect.stringMatching(/42/), over: false })
  })
})
