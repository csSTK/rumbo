import { describe, expect, it } from 'vitest'
import type { Booking } from './api'
import { groupBookings } from './group'
import { timeRange } from './BookingsPage'

const b = (id: string, starts_at: string | null): Booking => ({
  id, version: 1, trip_id: 't', stop_id: null, type: 'other', provider: null, confirmation_code: null,
  starts_at, ends_at: null, start_place_id: null, end_place_id: null, price_minor: null, currency: null,
  details: {}, has_attachment: false, source: 'manual',
})
const localIso = (y: number, m: number, d: number, h: number) => new Date(y, m - 1, d, h).toISOString()

describe('groupBookings', () => {
  it('groups by the local date of starts_at and labels trip days', () => {
    const groups = groupBookings(
      [b('a', localIso(2026, 11, 11, 9)), b('b', localIso(2026, 11, 10, 23)), b('c', localIso(2026, 11, 11, 18)), b('u', null)],
      2,
      '2026-11-10',
    )
    expect(groups.map((g) => [g.key, g.bookings.map((x) => x.id)])).toEqual([
      ['2026-11-10', ['b']],
      ['2026-11-11', ['a', 'c']],
      ['undated', ['u']],
    ])
    expect(groups[0].label).toMatch(/^Day 1 · /)
    expect(groups[1].label).toMatch(/^Day 2 · /)
    expect(groups[2].label).toBe('Undated')
  })

  it('labels dates outside the trip days or without a trip start by date only', () => {
    const outside = groupBookings([b('a', localIso(2026, 11, 20, 9))], 2, '2026-11-10')
    expect(outside[0].label).not.toMatch(/Day/)
    const noStart = groupBookings([b('a', localIso(2026, 11, 20, 9))], 2, null)
    expect(noStart[0].label).not.toMatch(/Day/)
  })

  it('has no groups for no bookings', () => {
    expect(groupBookings([], 0, null)).toEqual([])
  })

  it('groups by the date in the booking time zone, whatever the viewer zone is', () => {
    const instant = '2026-11-10T15:30:00Z' // 00:30 on Nov 11 in Tokyo, 07:30 on Nov 10 in Los Angeles
    const groups = groupBookings(
      [{ ...b('jp', instant), timezone: 'Asia/Tokyo' }, { ...b('us', instant), timezone: 'America/Los_Angeles' }],
      2,
      '2026-11-10',
    )
    expect(groups.map((g) => [g.key, g.bookings.map((x) => x.id)])).toEqual([
      ['2026-11-10', ['us']],
      ['2026-11-11', ['jp']],
    ])
  })

  it('falls back to the device zone for a missing or invalid time zone', () => {
    const iso = localIso(2026, 11, 11, 9)
    for (const timezone of [null, undefined, 'Not/AZone']) {
      expect(groupBookings([{ ...b('a', iso), timezone }], 2, '2026-11-10')[0].key).toBe('2026-11-11')
    }
  })

  it('shows the time range in the booking time zone', () => {
    const tokyo = { ...b('jp', '2026-11-10T15:30:00Z'), ends_at: '2026-11-10T17:00:00Z', timezone: 'Asia/Tokyo' }
    expect(timeRange(tokyo)).toMatch(/12:30 AM.*02:00 AM/)
  })
})
