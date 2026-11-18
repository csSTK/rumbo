import { describe, expect, it } from 'vitest'
import { i18n } from '../../shared/i18n'
import type { Day, PlaceBrief, Stay, Stop, Trip } from '../trips/api'
import type { Booking } from '../bookings/api'
import { buildIcs, escapeText, foldLine, hasCalendarEvents } from './ics'

const place = (name: string): PlaceBrief => ({ id: `p-${name}`, name, longitude: 1, latitude: 2, country_code: 'ES', timezone: null })
const stop = (id: string, name: string, position: number): Stop => ({
  id, day_id: 'd1', position, place_id: `p-${name}`, place: place(name), kind: 'sight',
  planned_arrival: null, planned_departure: null, duration_minutes: null, notes: null, source: 'manual', version: 1,
})
const day = (over: Partial<Day> = {}): Day => ({
  id: 'd1', trip_id: 't1', position: 0, title: null, notes: null, overnight_stop_id: null, version: 1,
  stops: [stop('s1', 'Sagrada Familia', 0), stop('s2', 'Park Güell', 1)], ...over,
})
const trip = (over: Partial<Trip> = {}): Trip => ({
  id: 't1', title: 'Spain', start_date: '2027-05-01', end_date: '2027-05-03', travel_style: 'road_trip',
  vehicle_profile: null, max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, destination_place_id: null, destination: null,
  version: 1, created_at: '', updated_at: '', role: 'owner', ...over,
})
const booking = (over: Partial<Booking> = {}): Booking => ({
  id: 'b1', version: 1, trip_id: 't1', stop_id: null, type: 'flight', provider: 'Iberia', confirmation_code: 'XY12',
  starts_at: '2027-05-01T08:30:00Z', ends_at: '2027-05-01T10:00:00Z', start_place_id: null, end_place_id: null,
  price_minor: null, currency: null, details: {}, has_attachment: false, source: 'manual', ...over,
})
const unfold = (s: string) => s.replace(/\r\n /g, '')
const lines = (s: string) => s.split('\r\n')

describe('foldLine', () => {
  it('folds long UTF-8 lines at 75 octets without splitting a character', () => {
    const folded = foldLine('SUMMARY:' + 'ü'.repeat(100))
    const parts = folded.split('\r\n')
    expect(parts.length).toBeGreaterThan(1)
    for (const [i, p] of parts.entries()) {
      expect(new TextEncoder().encode(i === 0 ? p : p.slice(1)).length).toBeLessThanOrEqual(i === 0 ? 75 : 74)
      if (i > 0) expect(p.startsWith(' ')).toBe(true)
    }
    expect(unfold(folded)).toBe('SUMMARY:' + 'ü'.repeat(100))
  })
  it('leaves short lines alone', () => expect(foldLine('A:b')).toBe('A:b'))
})

describe('escapeText', () => {
  it('escapes backslash, comma, semicolon and newlines', () => {
    expect(escapeText('a,b;c\\d\ne\r\nf')).toBe(String.raw`a\,b\;c\\d\ne\nf`)
  })
})

describe('buildIcs', () => {
  it('builds a CRLF VCALENDAR with an all-day event per day', () => {
    const ics = buildIcs(trip(), [day(), day({ id: 'd2', position: 1, title: 'Beach, day' })], [])
    expect(ics.startsWith('BEGIN:VCALENDAR\r\n')).toBe(true)
    expect(ics.endsWith('END:VCALENDAR\r\n')).toBe(true)
    expect(ics).not.toMatch(/[^\r]\n/)
    expect(ics).toContain('VERSION:2.0')
    expect(ics).toContain('UID:d1@rumbo')
    expect(ics).toContain('DTSTART;VALUE=DATE:20270501')
    expect(ics).toContain('DTEND;VALUE=DATE:20270502')
    expect(ics).toContain('DTSTART;VALUE=DATE:20270502')
    expect(ics).toContain('DTSTAMP:')
    expect(ics).toContain('SUMMARY:Day 1: Sagrada Familia')
    expect(ics).toContain('SUMMARY:Day 2: Beach\\, day')
    expect(unfold(ics)).toContain('DESCRIPTION:Sagrada Familia\\nPark Güell')
  })

  it('uses the stay place name when the day has no title', () => {
    const stay = { id: 'st', place: place('Barcelona'), days: [day()] } as unknown as Stay
    const ics = buildIcs(trip(), [day({ stay_id: 'st' })], [], { stays: [stay] })
    expect(ics).toContain('SUMMARY:Day 1: Barcelona')
  })

  it('writes no day events without a trip start_date', () => {
    const ics = buildIcs(trip({ start_date: null }), [day()], [booking()])
    expect(ics).not.toContain('UID:d1@rumbo')
    expect(ics).toContain('UID:b1@rumbo')
  })

  it('writes a timed UTC event per booking with a 1 h default and the place as location', () => {
    const ics = buildIcs(trip(), [], [
      booking(),
      booking({ id: 'b2', ends_at: null, start_place_id: 'p-Gare', provider: 'SNCF', type: 'train' }),
    ], { places: new Map([['p-Gare', place('Gare du Nord')]]) })
    expect(ics).toContain('DTSTART:20270501T083000Z')
    expect(ics).toContain('DTEND:20270501T100000Z')
    expect(ics).toContain('SUMMARY:Flight: Iberia')
    expect(ics).toContain('DTEND:20270501T093000Z')
    expect(ics).toContain('LOCATION:Gare du Nord')
  })

  it('converts offset times to UTC and skips bookings without a start', () => {
    const ics = buildIcs(trip(), [], [
      booking({ starts_at: '2027-05-01T10:30:00+02:00', ends_at: null }),
      booking({ id: 'b3', starts_at: null }),
    ])
    expect(ics).toContain('DTSTART:20270501T083000Z')
    expect(ics).not.toContain('UID:b3@rumbo')
  })

  it('has stable UIDs across runs', () => {
    const uids = (s: string) => lines(s).filter((l) => l.startsWith('UID:'))
    expect(uids(buildIcs(trip(), [day()], [booking()]))).toEqual(uids(buildIcs(trip(), [day()], [booking()])))
  })

  it('escapes user content and folds long lines', () => {
    const ics = buildIcs(trip(), [day({ title: 'A;B,' + 'x'.repeat(120) })], [])
    for (const l of lines(ics)) expect(new TextEncoder().encode(l).length).toBeLessThanOrEqual(75)
    expect(unfold(ics)).toContain(String.raw`SUMMARY:Day 1: A\;B\,` + 'x'.repeat(120))
  })

  it('writes generated text in the active language', async () => {
    await i18n.changeLanguage('de')
    const ics = buildIcs(trip(), [day({ title: 'Strand' })], [booking()])
    expect(ics).toContain('SUMMARY:Tag 1: Strand')
    expect(ics).toContain('SUMMARY:Flug: Iberia')
  })
})

describe('hasCalendarEvents', () => {
  it('is false when nothing is dated: no start_date and no booking with a start', () => {
    expect(hasCalendarEvents(trip({ start_date: null }), [day()], [booking({ starts_at: null })])).toBe(false)
  })

  it('is false for an empty trip without start_date and without bookings', () => {
    expect(hasCalendarEvents(trip({ start_date: null }), [], [])).toBe(false)
  })

  it('is false for a booking with an unreadable start', () => {
    expect(hasCalendarEvents(trip({ start_date: null }), [], [booking({ starts_at: 'not a date' })])).toBe(false)
  })

  it('is true with a start_date and at least one day', () => {
    expect(hasCalendarEvents(trip(), [day()], [])).toBe(true)
  })

  it('is true with a dated booking and no start_date', () => {
    expect(hasCalendarEvents(trip({ start_date: null }), [], [booking()])).toBe(true)
  })
})
