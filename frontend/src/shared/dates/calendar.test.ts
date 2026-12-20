import { describe, expect, it } from 'vitest'
import { calendarDate, daysBetween, tripDate } from './calendar'

const deviceDate = (iso: string) => {
  const d = new Date(iso)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

describe('calendarDate', () => {
  it('gives the calendar date of an instant in the given zone', () => {
    // 16:00Z on 27 March is already 28 March in Tokyo (UTC+9)
    expect(calendarDate('2027-03-27T16:00:00Z', 'Asia/Tokyo')).toBe('2027-03-28')
    expect(calendarDate(new Date('2027-03-27T16:00:00Z'), 'Asia/Tokyo')).toBe('2027-03-28')
  })

  it('uses the device zone for a missing, empty or unknown zone', () => {
    const iso = '2027-03-27T23:30:00Z'
    expect(calendarDate(iso)).toBe(deviceDate(iso))
    expect(calendarDate(iso, null)).toBe(deviceDate(iso))
    expect(calendarDate(iso, '')).toBe(deviceDate(iso))
    expect(calendarDate(iso, 'Not/AZone')).toBe(deviceDate(iso))
  })

  it('flips at local midnight across the spring change (Lisbon, 28 March 2027)', () => {
    expect(calendarDate('2027-03-27T23:59:00Z', 'Europe/Lisbon')).toBe('2027-03-27')
    expect(calendarDate('2027-03-28T00:30:00Z', 'Europe/Lisbon')).toBe('2027-03-28')
  })

  it('keeps both sides of the autumn change on their own dates (New York, 7 November 2027)', () => {
    // 03:30Z is 23:30 EDT on 6 November; 05:30Z is 01:30 EST on 7 November
    expect(calendarDate('2027-11-07T03:30:00Z', 'America/New_York')).toBe('2027-11-06')
    expect(calendarDate('2027-11-07T05:30:00Z', 'America/New_York')).toBe('2027-11-07')
  })
})

describe('tripDate', () => {
  it('adds whole days to the trip start date', () => {
    expect(tripDate('2027-02-27', 0)).toBe('2027-02-27')
    expect(tripDate('2027-02-27', 2)).toBe('2027-03-01')
  })

  it('does not shift across a DST change', () => {
    expect(tripDate('2027-03-27', 1)).toBe('2027-03-28')
    expect(tripDate('2027-03-13', 1)).toBe('2027-03-14')
  })
})

describe('daysBetween', () => {
  it('counts whole calendar days from the first date to the second', () => {
    expect(daysBetween('2027-03-10', '2027-03-14')).toBe(4)
    expect(daysBetween('2027-03-14', '2027-03-10')).toBe(-4)
    expect(daysBetween('2027-03-10', '2027-03-10')).toBe(0)
  })

  it('does not count a DST change as a partial day', () => {
    expect(daysBetween('2027-03-13', '2027-03-14')).toBe(1)
  })
})
