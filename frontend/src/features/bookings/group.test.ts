import { describe, expect, it } from 'vitest'
import type { Booking } from './api'
import { groupBookings } from './group'
import { timeRange } from './BookingsPage'
import { zoneOf } from './transport'
import { bookingZones, bookingTimeRange, endDateLabel } from './zones'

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

describe('bookingTimeRange', () => {
  const zones = new Map([['lis', 'Europe/Lisbon'], ['mad', 'Europe/Madrid']])
  const train: Booking = { ...b('t', '2026-11-10T22:10:00Z'), type: 'train', ends_at: '2026-11-11T06:05:00Z', start_place_id: 'lis', end_place_id: 'mad' }

  it('marks an overnight arrival with +1 and names the arrival zone', () => {
    expect(bookingTimeRange(train, zones)).toBe('10:10 PM – 07:05 AM +1 (Europe/Madrid)')
  })

  it('shows the end date of a multi-day booking', () => {
    const hotel: Booking = { ...b('h', '2026-11-10T14:00:00Z'), type: 'accommodation', ends_at: '2026-11-13T10:00:00Z', timezone: 'Europe/Lisbon' }
    expect(bookingTimeRange(hotel, zones)).toMatch(/^02:00 PM – .*13.*, 10:00 AM$/)
    expect(endDateLabel(hotel, zones)).toMatch(/13/)
  })

  it('shows neither +1 nor an end date for a same-day booking', () => {
    const same = { ...b('s', '2026-11-10T10:00:00Z'), ends_at: '2026-11-10T12:00:00Z', timezone: 'Europe/Lisbon' }
    expect(bookingTimeRange(same)).toBe('10:00 AM – 12:00 PM')
  })

  it('groups by the start place zone when the booking has no zone of its own', () => {
    const late = { ...b('l', '2026-11-10T23:30:00Z'), start_place_id: 'mad' }
    expect(groupBookings([late], 2, '2026-11-10', zones)[0].key).toBe('2026-11-11')
  })
})

describe('zone precedence', () => {
  it('uses the place zone before the booking timezone, like the day view', () => {
    const conflict: Booking = {
      ...b('c', '2026-11-10T22:10:00Z'), type: 'train', ends_at: '2026-11-11T06:05:00Z',
      start_place_id: 'lis', end_place_id: 'mad', timezone: 'Asia/Tokyo',
    }
    const zones = new Map([['lis', 'Europe/Lisbon'], ['mad', 'Europe/Madrid']])
    expect(bookingZones(conflict, zones)).toEqual({ start: 'Europe/Lisbon', end: 'Europe/Madrid' })
    const place = (timezone: string) => ({ name: 'x', timezone })
    expect(bookingZones(conflict, zones).start).toBe(zoneOf(place('Europe/Lisbon'), conflict))
    expect(bookingZones(conflict, zones).end).toBe(zoneOf(place('Europe/Madrid'), conflict))
    expect(bookingTimeRange(conflict, zones)).toBe('10:10 PM – 07:05 AM +1 (Europe/Madrid)')
  })

  it('treats an unknown booking zone as unset when grouping', () => {
    const odd = { ...b('o', '2026-11-10T23:30:00Z'), start_place_id: 'mad', timezone: 'Not/AZone' }
    expect(groupBookings([odd], 2, '2026-11-10', new Map([['mad', 'Europe/Madrid']]))[0].key).toBe('2026-11-11')
  })
})
