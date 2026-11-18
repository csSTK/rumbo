import { describe, expect, it } from 'vitest'
import { localDate, pickToday } from '../trips/today/pickToday'
import { dailySpendLabel, expenseDefaultDate, groupExpenses, today, totalSpent } from './summary'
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
      expect(localDate(now)).toBe('2026-11-10')
      expect(expenseDefaultDate(pick)).not.toBe(localDate(now))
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
