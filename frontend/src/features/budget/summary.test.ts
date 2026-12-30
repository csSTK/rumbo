import { describe, expect, it } from 'vitest'
import { calendarDate } from '../../shared/dates/calendar'
import { pickToday } from '../trips/today/pickToday'
import { bookingNights, chargesOf, comparableBudgetMinor, dailySpendLabel, expenseDefaultDate, groupExpenses, spendOnDate, splitMinor, today, totalSpent } from './summary'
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

  it('dailySpendLabel multiplies the per-person budget by the people joining', () => {
    expect(dailySpendLabel(4200, 5000, 'EUR', 2)).toEqual({ text: expect.stringMatching(/42.*of.*100/), over: false })
    expect(dailySpendLabel(10100, 5000, 'EUR', 2).over).toBe(true)
    expect(dailySpendLabel(4200, 5000, 'EUR', 1).text).toMatch(/of.*50/)
  })

  it('dailySpendLabel shows only the spend when nobody joins the day', () => {
    const label = dailySpendLabel(4200, 5000, 'EUR', 0)
    expect(label.text).toMatch(/42/)
    expect(label.text).not.toMatch(/of/)
    expect(label.over).toBe(false)
  })
})

describe('expenseDefaultDate', () => {
  const place = (id: string, timezone: string | null) => ({ id, name: id, longitude: 0, latitude: 0, country_code: 'NZ', timezone })
  const stop = (id: string, placeId: string) => ({
    id, day_id: 'x', position: 0, place_id: placeId, kind: 'sight', planned_arrival: null,
    planned_departure: null, duration_minutes: null, notes: null, source: 'manual', version: 1, place: place(placeId, null),
  })
  const day = (position: number, stops: ReturnType<typeof stop>[] = []) => ({
    id: `d${position}`, trip_id: 't', position, title: null, notes: null, overnight_stop_id: null, version: 1, stops,
  })
  const trip = { start_date: '2026-11-10', end_date: '2026-11-12' }

  it('uses the trip zone date, like Today, when the device is on another day near midnight', () => {
    // The device zone is pinned to UTC for this test: no instant can differ from every device zone (-12..+14),
    // since the trip zone's date always falls between the device dates of those zones.
    // 11:30 UTC on Nov 10 is 00:30 on Nov 11 in Auckland (UTC+13), but still Nov 10 on the device.
    const deviceTz = process.env.TZ
    process.env.TZ = 'UTC'
    try {
      const zones = new Map([['pa', 'Pacific/Auckland']])
      const days = [day(0), day(1, [stop('s', 'pa')]), day(2)]
      const now = new Date('2026-11-10T11:30:00Z')
      const pick = pickToday(trip, days, now, zones)
      expect(expenseDefaultDate(pick)).toBe('2026-11-11')
      expect(calendarDate(now)).toBe('2026-11-10')
      expect(expenseDefaultDate(pick)).not.toBe(calendarDate(now))
    } finally {
      if (deviceTz === undefined) delete process.env.TZ
      else process.env.TZ = deviceTz
    }
  })

  it('falls back to the device date without a trip-day pick', () => {
    const pick = pickToday(trip, [], new Date('2026-12-20T12:00:00Z'), new Map())
    expect(pick.status).toBe('after')
    expect(expenseDefaultDate(pick)).toBe(today())
    expect(expenseDefaultDate(null)).toBe(today())
  })
})

const hotel = (over: Record<string, unknown> = {}) => ({
  id: 'b1', type: 'accommodation', starts_at: '2026-11-10T14:00:00Z', ends_at: '2026-11-13T09:00:00Z', timezone: 'Europe/Lisbon', ...over,
})
const hotelExpense = (over: Partial<Expense> = {}) => exp('h', { booking_id: 'b1', category: 'accommodation', amount_minor: 30000, amount_trip_minor: 30000, ...over })

describe('splitMinor', () => {
  it('puts the remainder on the first night so the parts add up exactly', () => {
    expect(splitMinor(30000, 3)).toEqual([10000, 10000, 10000])
    expect(splitMinor(10001, 3)).toEqual([3335, 3333, 3333])
    expect(splitMinor(10002, 3).reduce((a, b) => a + b)).toBe(10002)
  })
})

describe('spreading accommodation over nights', () => {
  it('counts a 300 EUR hotel of 3 nights as 100 per night in the per-day totals', () => {
    const groups = groupExpenses([hotelExpense()], 4, '2026-11-10', [hotel()])
    expect(groups.map((g) => [g.key, g.spentMinor])).toEqual([['2026-11-10', 10000], ['2026-11-11', 10000], ['2026-11-12', 10000]])
    expect(groups[0].expenses.map((e) => e.id)).toEqual(['h'])
    expect(groups[1].expenses).toEqual([])
    expect(groups[1].carried.map((c) => c.night)).toEqual([{ n: 2, of: 3 }])
    expect(groups[0].carried).toEqual([])
    expect(groups.every((g) => g.tripDay)).toBe(true)
  })

  it('adds the remainder in minor units on the first night and the nights sum to the amount', () => {
    const groups = groupExpenses([hotelExpense({ amount_minor: 10001, amount_trip_minor: 10001 })], 4, '2026-11-10', [hotel()])
    expect(groups.map((g) => g.spentMinor)).toEqual([3335, 3333, 3333])
    expect(groups.reduce((n, g) => n + g.spentMinor, 0)).toBe(10001)
  })

  it('reads the nights in the booking zone, not the viewer zone', () => {
    const late = hotel({ starts_at: '2026-11-10T23:30:00Z', ends_at: '2026-11-12T23:30:00Z', timezone: 'Asia/Tokyo' })
    expect(bookingNights(late)).toEqual(['2026-11-11', '2026-11-12'])
  })

  it('leaves unlinked, non-accommodation, one-night and unconverted expenses unchanged', () => {
    const plain = exp('a')
    expect(chargesOf(plain, [hotel()]).map((c) => [c.date, c.minor, c.night])).toEqual([['2026-11-10', 1000, null]])
    const train = hotelExpense({ id: 't' })
    expect(chargesOf(train, [hotel({ type: 'train' })])).toHaveLength(1)
    expect(chargesOf(hotelExpense(), [hotel({ ends_at: '2026-11-11T09:00:00Z' })])).toHaveLength(1)
    expect(chargesOf(hotelExpense({ amount_trip_minor: null }), [hotel()])).toHaveLength(1)
    expect(chargesOf(hotelExpense(), [])).toHaveLength(1)
    expect(chargesOf(hotelExpense(), [hotel({ ends_at: null })])).toHaveLength(1)
    expect(groupExpenses([plain, hotelExpense({ booking_id: null })], 3, '2026-11-10', [hotel()]).map((g) => g.spentMinor)).toEqual([31000])
  })

  it('spreads a campsite booking too', () => {
    expect(chargesOf(hotelExpense(), [hotel({ type: 'campsite' })])).toHaveLength(3)
  })

  it('keeps nights outside the trip on their own date, without a daily budget', () => {
    const groups = groupExpenses([hotelExpense()], 2, '2026-11-11', [hotel()])
    expect(groups.map((g) => [g.key, g.tripDay, g.spentMinor])).toEqual([['2026-11-10', false, 10000], ['2026-11-11', true, 10000], ['2026-11-12', true, 10000]])
  })

  it('spreads on an undated trip too, without trip days', () => {
    const groups = groupExpenses([hotelExpense()], 3, null, [hotel()])
    expect(groups.map((g) => [g.tripDay, g.spentMinor])).toEqual([[false, 10000], [false, 10000], [false, 10000]])
  })

  it('shows the spent-on card in its own group when it is not a night', () => {
    const groups = groupExpenses([hotelExpense({ spent_on: '2026-11-01' })], 3, '2026-11-10', [hotel()])
    expect(groups[0]).toMatchObject({ key: '2026-11-01', spentMinor: 0, carried: [] })
    expect(groups[0].expenses).toHaveLength(1)
    expect(groups[1].carried).toHaveLength(1)
  })

  it('spendOnDate counts one night for the Today view', () => {
    expect(spendOnDate([hotelExpense(), exp('a')], '2026-11-11', [hotel()])).toEqual({ spentMinor: 10000, unconverted: 0 })
    expect(spendOnDate([hotelExpense()], '2026-11-13', [hotel()])).toEqual({ spentMinor: 0, unconverted: 0 })
  })
})

describe('dailySpendLabel while the headcount loads', () => {
  it('shows only the spend, no limit and no over flag, for null people', () => {
    const label = dailySpendLabel(9000, 5000, 'EUR', null)
    expect(label.text).toMatch(/90/)
    expect(label.text).not.toMatch(/of/)
    expect(label.over).toBe(false)
  })
})

describe('dailySpendLabel with a converted budget', () => {
  it('marks the limit as approximate', () => {
    expect(dailySpendLabel(1000, 4800, 'EUR', 1, true).text).toMatch(/of ≈/)
    expect(dailySpendLabel(1000, 4800, 'EUR', 1).text).not.toMatch(/≈/)
  })
})

describe('comparableBudgetMinor', () => {
  it('returns the budget when it is in the trip currency', () => {
    expect(comparableBudgetMinor({ daily_budget_minor: 6000, daily_budget_currency: 'EUR' }, 'EUR')).toBe(6000)
  })

  it('returns the budget for an older row without a budget currency', () => {
    expect(comparableBudgetMinor({ daily_budget_minor: 6000, daily_budget_currency: null }, 'EUR')).toBe(6000)
  })

  it('returns null when the budget is in another currency than the trip and there is no rate', () => {
    expect(comparableBudgetMinor({ daily_budget_minor: 6000, daily_budget_currency: 'USD' }, 'EUR')).toBeNull()
    expect(comparableBudgetMinor({ daily_budget_minor: 6000, daily_budget_currency: 'USD' }, 'EUR', null)).toBeNull()
  })

  it('converts a budget in another currency with the ECB rate of that pair', () => {
    const rate = { from_currency: 'USD', to_currency: 'EUR', rate: '0.8', rate_date: '2026-11-06' }
    expect(comparableBudgetMinor({ daily_budget_minor: 6000, daily_budget_currency: 'USD' }, 'EUR', rate)).toBe(4800)
  })

  it('shifts the minor units when the currencies have a different exponent', () => {
    const rate = { from_currency: 'EUR', to_currency: 'JPY', rate: '160', rate_date: null }
    expect(comparableBudgetMinor({ daily_budget_minor: 5000, daily_budget_currency: 'EUR' }, 'JPY', rate)).toBe(8000)
  })

  it('ignores a rate of another pair of currencies', () => {
    const rate = { from_currency: 'GBP', to_currency: 'EUR', rate: '1.2', rate_date: null }
    expect(comparableBudgetMinor({ daily_budget_minor: 6000, daily_budget_currency: 'USD' }, 'EUR', rate)).toBeNull()
  })

  it('returns null without a budget or trip', () => {
    expect(comparableBudgetMinor({ daily_budget_minor: null, daily_budget_currency: null }, 'EUR')).toBeNull()
    expect(comparableBudgetMinor(undefined, 'EUR')).toBeNull()
  })
})
