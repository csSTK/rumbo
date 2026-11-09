import { describe, expect, it } from 'vitest'
import type { Booking } from './api'
import { groupBookings } from './group'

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
})
