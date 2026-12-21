import { describe, expect, it } from 'vitest'
import type { Booking } from './api'
import { dayDate } from '../journal/storyData'
import { calendarDate, knownZone } from '../../shared/dates/calendar'
import { endDayOffset } from './zones'
import { zoneOf } from './transport'

// Pins the behaviour of the former private copies of the date-in-zone / day-difference rules
// (bookings localDate/knownZone, endDayOffset, journal dayDate, transport validZone).
const device = (iso: string) => {
  const d = new Date(iso)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

const booking = (starts_at: string | null, ends_at: string | null, timezone: string | null = null) =>
  ({ starts_at, ends_at, timezone, start_place_id: null, end_place_id: null, kind: 'accommodation' }) as unknown as Booking

describe('calendarDate as the bookings localDate', () => {
  it('uses the zone, and the device zone for null, empty and unknown zones', () => {
    const iso = '2027-06-01T23:30:00Z'
    expect(calendarDate(iso, 'Europe/Lisbon')).toBe('2027-06-02')
    expect(calendarDate(iso)).toBe(device(iso))
    expect(calendarDate(iso, null)).toBe(device(iso))
    expect(calendarDate(iso, '')).toBe(device(iso))
    expect(calendarDate(iso, 'Not/AZone')).toBe(device(iso))
  })

  it('handles year ends, DST days and dates before 1970', () => {
    expect(calendarDate('2026-12-31T23:30:00Z', 'Asia/Tokyo')).toBe('2027-01-01')
    expect(calendarDate('2027-01-01T00:30:00Z', 'America/New_York')).toBe('2026-12-31')
    expect(calendarDate('2027-03-28T00:30:00Z', 'Europe/Lisbon')).toBe('2027-03-28')
    expect(calendarDate('1969-12-31T23:30:00Z', 'UTC')).toBe('1969-12-31')
    expect(calendarDate('1960-06-15T12:00:00Z', 'UTC')).toBe('1960-06-15')
  })

  // Known difference: the old bookings localDate returned 'NaN-NaN-NaN' for an unparseable instant
  // (with or without a zone); the shared helper throws. Inputs are server timestamps, never unparseable.
  it('throws for an unparseable instant (the old copy returned NaN-NaN-NaN)', () => {
    expect(() => calendarDate('garbage', 'UTC')).toThrow(RangeError)
    expect(() => calendarDate('garbage')).toThrow(RangeError)
  })
})

describe('knownZone', () => {
  it('returns the zone when known, else null', () => {
    expect(knownZone('Europe/Madrid')).toBe('Europe/Madrid')
    expect(knownZone('Not/AZone')).toBeNull()
    expect(knownZone('')).toBeNull()
    expect(knownZone(null)).toBeNull()
    expect(knownZone(undefined)).toBeNull()
  })
})

describe('endDayOffset', () => {
  it('is 0 without both instants', () => {
    expect(endDayOffset(booking(null, '2027-06-02T10:00:00Z'))).toBe(0)
    expect(endDayOffset(booking('2027-06-02T10:00:00Z', null))).toBe(0)
  })

  it('counts local calendar days, zone aware', () => {
    expect(endDayOffset(booking('2027-06-01T10:00:00Z', '2027-06-04T10:00:00Z', 'UTC'))).toBe(3)
    expect(endDayOffset(booking('2027-06-01T23:30:00Z', '2027-06-02T00:30:00Z', 'UTC'))).toBe(1)
    expect(endDayOffset(booking('2027-06-01T23:30:00Z', '2027-06-02T00:30:00Z', 'Europe/Lisbon'))).toBe(0)
  })

  it('counts across a DST change and a year end', () => {
    expect(endDayOffset(booking('2027-03-27T12:00:00Z', '2027-03-29T12:00:00Z', 'Europe/Lisbon'))).toBe(2)
    expect(endDayOffset(booking('2026-12-31T12:00:00Z', '2027-01-02T12:00:00Z', 'UTC'))).toBe(2)
  })

  it('is negative when the end is before the start', () => {
    expect(endDayOffset(booking('2027-06-03T10:00:00Z', '2027-06-01T10:00:00Z', 'UTC'))).toBe(-2)
  })
})

describe('dayDate', () => {
  it('adds days to the start date, across month, year and leap ends', () => {
    expect(dayDate('2026-12-30', 3)).toBe('2027-01-02')
    expect(dayDate('2028-02-28', 1)).toBe('2028-02-29')
    expect(dayDate('1969-12-30', 3)).toBe('1970-01-02')
    expect(dayDate('2027-03-27', 1)).toBe('2027-03-28')
  })

  it('is null without a start date or for an unparseable one', () => {
    expect(dayDate(null, 1)).toBeNull()
    expect(dayDate('', 1)).toBeNull()
    expect(dayDate('not-a-date', 1)).toBeNull()
  })
})

describe('zoneOf', () => {
  const place = (timezone: string | null) => ({ name: 'x', timezone })
  it('prefers a known place zone, then a known booking zone, else null', () => {
    expect(zoneOf(place('Europe/Lisbon'), booking(null, null, 'Asia/Tokyo'))).toBe('Europe/Lisbon')
    expect(zoneOf(place('Not/AZone'), booking(null, null, 'Asia/Tokyo'))).toBe('Asia/Tokyo')
    expect(zoneOf(place(null), booking(null, null, 'Not/AZone'))).toBeNull()
    expect(zoneOf(place(null), booking(null, null, null))).toBeNull()
  })
})
