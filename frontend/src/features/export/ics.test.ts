import { describe, expect, it } from 'vitest'
import { i18n } from '../../shared/i18n'
import type { Day, Lodging, PlaceBrief, Stay, Stop, Trip } from '../trips/api'
import type { Booking } from '../bookings/api'
import { bookingTitle } from '../bookings/transport'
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
  daily_budget_currency: null, fuel_consumption_per_100: null, fuel_price: null, fuel_price_currency: null, fuel_price_trip: null, fuel_price_rate_date: null, currency: 'EUR', cover_image_url: null, destination_place_id: null, destination: null, origin_place_id: null, origin: null,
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

  describe('transport titles', () => {
    const places = new Map([
      ['p-ber', place('Berlin')],
      ['p-tyo', place('Tokyo')],
    ])
    const summary = (b: Booking) => unfold(buildIcs(trip(), [], [b], { places })).match(/SUMMARY:(.*)/)![1]

    it('titles a flight with number and route like bookingTitle', () => {
      const b = booking({ details: { flight_number: 'LH714' }, start_place_id: 'p-ber', end_place_id: 'p-tyo' })
      expect(summary(b)).toBe('LH714 · Berlin → Tokyo')
      expect(summary(b)).toBe(bookingTitle(b, places))
    })

    it('uses the route alone without a number and the old title without both places', () => {
      expect(summary(booking({ type: 'train', start_place_id: 'p-ber', end_place_id: 'p-tyo' }))).toBe('Berlin → Tokyo')
      expect(summary(booking({ type: 'train', provider: 'DB', start_place_id: 'p-ber' }))).toBe('Train: DB')
    })

    it('keeps the old title for other booking kinds', () => {
      const b = booking({ type: 'activity', provider: 'Tour', start_place_id: 'p-ber', end_place_id: 'p-tyo' })
      expect(summary(b)).toBe('Activity: Tour')
    })
  })

  describe('time zones', () => {
    const zoned = (name: string, timezone: string | null): PlaceBrief => ({ ...place(name), timezone })
    const places = new Map([
      ['p-lis', zoned('Lisbon', 'Europe/Lisbon')],
      ['p-nyc', zoned('New York', 'America/New_York')],
      ['p-tyo', zoned('Tokyo', 'Asia/Tokyo')],
      ['p-none', zoned('Nowhere', null)],
    ])
    const count = (ics: string, s: string) => ics.split(s).length - 1

    it('writes Lisbon bookings in local summer and winter time with one VTIMEZONE', () => {
      const ics = buildIcs(trip(), [], [
        booking({ id: 'sum', starts_at: '2027-07-01T10:00:00Z', ends_at: '2027-07-01T11:00:00Z', start_place_id: 'p-lis' }),
        booking({ id: 'win', starts_at: '2027-01-15T10:00:00Z', ends_at: '2027-01-15T11:00:00Z', start_place_id: 'p-lis' }),
      ], { places })
      expect(ics).toContain('DTSTART;TZID=Europe/Lisbon:20270701T110000')
      expect(ics).toContain('DTEND;TZID=Europe/Lisbon:20270701T120000')
      expect(ics).toContain('DTSTART;TZID=Europe/Lisbon:20270115T100000')
      expect(count(ics, 'BEGIN:VTIMEZONE')).toBe(1)
      expect(count(ics, 'TZID:Europe/Lisbon\r\n')).toBe(1)
      expect(ics).toContain('BEGIN:DAYLIGHT\r\nDTSTART:20270328T010000\r\nTZOFFSETFROM:+0000\r\nTZOFFSETTO:+0100')
      expect(ics).toContain('BEGIN:STANDARD\r\nDTSTART:20271031T020000\r\nTZOFFSETFROM:+0100\r\nTZOFFSETTO:+0000')
    })

    it('writes New York in daylight time', () => {
      const ics = buildIcs(trip(), [], [
        booking({ starts_at: '2027-07-01T14:00:00Z', ends_at: '2027-07-01T15:00:00Z', start_place_id: 'p-nyc' }),
      ], { places })
      expect(ics).toContain('DTSTART;TZID=America/New_York:20270701T100000')
      expect(ics).toContain('TZOFFSETFROM:-0500\r\nTZOFFSETTO:-0400')
    })

    it('gives a zone without DST one STANDARD component', () => {
      const ics = buildIcs(trip(), [], [
        booking({ starts_at: '2027-05-01T03:00:00Z', ends_at: '2027-05-01T04:00:00Z', start_place_id: 'p-tyo' }),
      ], { places })
      expect(ics).toContain('DTSTART;TZID=Asia/Tokyo:20270501T120000')
      expect(count(ics, 'BEGIN:STANDARD')).toBe(1)
      expect(count(ics, 'BEGIN:DAYLIGHT')).toBe(0)
      expect(ics).toContain('TZOFFSETFROM:+0900\r\nTZOFFSETTO:+0900')
    })

    it('uses the end place zone for the end of a flight', () => {
      const ics = buildIcs(trip(), [], [
        booking({ starts_at: '2027-07-01T10:00:00Z', ends_at: '2027-07-01T18:00:00Z', start_place_id: 'p-lis', end_place_id: 'p-nyc' }),
      ], { places })
      expect(ics).toContain('DTSTART;TZID=Europe/Lisbon:20270701T110000')
      expect(ics).toContain('DTEND;TZID=America/New_York:20270701T140000')
      expect(count(ics, 'BEGIN:VTIMEZONE')).toBe(2)
    })

    it('keeps the start in UTC when only the end place has a zone, and the end follows the start zone when it has none', () => {
      const onlyEnd = buildIcs(trip(), [], [
        booking({ starts_at: '2027-07-01T10:00:00Z', ends_at: '2027-07-01T18:00:00Z', start_place_id: 'p-none', end_place_id: 'p-nyc' }),
      ], { places })
      expect(onlyEnd).toContain('DTSTART:20270701T100000Z')
      expect(onlyEnd).toContain('DTEND;TZID=America/New_York:20270701T140000')
      const onlyStart = buildIcs(trip(), [], [
        booking({ starts_at: '2027-07-01T10:00:00Z', ends_at: '2027-07-01T18:00:00Z', start_place_id: 'p-lis', end_place_id: 'p-none' }),
      ], { places })
      expect(onlyStart).toContain('DTSTART;TZID=Europe/Lisbon:20270701T110000')
      expect(onlyStart).toContain('DTEND;TZID=Europe/Lisbon:20270701T190000')
    })

    it('falls back to UTC without a place time zone and writes no VTIMEZONE', () => {
      const ics = buildIcs(trip(), [], [
        booking({ start_place_id: 'p-none' }),
        booking({ id: 'b2', start_place_id: null }),
      ], { places })
      expect(count(ics, 'DTSTART:20270501T083000Z')).toBe(2)
      expect(ics).not.toContain('VTIMEZONE')
      expect(ics).not.toContain('TZID')
    })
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

describe('buildIcs lodgings', () => {
  const lodging = (id: string, placeName: string, days: Day[]): Lodging => ({
    id, trip_id: 't1', place_id: `p-${placeName}`, place: place(placeName), booking_id: null, notes: null, version: 1, days,
  })
  const four = [day({ id: 'd1', position: 0 }), day({ id: 'd2', position: 1 }), day({ id: 'd3', position: 2 }), day({ id: 'd4', position: 3 })]

  it('writes an all-day event per lodging from its first night to the check-out date', () => {
    const lodgings = [lodging('l1', 'Hotel Sol', [four[0], four[1]]), lodging('l2', 'Hostel Mar', [four[2], four[3]])]
    const ics = unfold(buildIcs(trip(), four, [], { lodgings }))
    const event = (uid: string) => ics.split('BEGIN:VEVENT').find((e) => e.includes(`UID:${uid}@rumbo`)) ?? ''
    expect(event('l1')).toContain('DTSTART;VALUE=DATE:20270501')
    expect(event('l1')).toContain('DTEND;VALUE=DATE:20270503')
    expect(event('l2')).toContain('DTSTART;VALUE=DATE:20270503')
    expect(event('l2')).toContain('DTEND;VALUE=DATE:20270505')
  })

  it('names the event Stay with the place and sets the place as LOCATION', () => {
    const ics = unfold(buildIcs(trip(), four, [], { lodgings: [lodging('l1', 'Hotel Sol', [four[0]])] }))
    expect(ics).toContain('SUMMARY:Stay: Hotel Sol')
    expect(ics).toContain('LOCATION:Hotel Sol')
  })

  it('writes no lodging events without a trip start_date', () => {
    const ics = buildIcs(trip({ start_date: null }), four, [], { lodgings: [lodging('l1', 'Hotel Sol', [four[0]])] })
    expect(ics).not.toContain('UID:l1@rumbo')
  })

  it('escapes the place name in SUMMARY and LOCATION', () => {
    const ics = unfold(buildIcs(trip(), four, [], { lodgings: [lodging('l1', 'Hotel Sol, Plaza; Norte', [four[0]])] }))
    expect(ics).toContain(String.raw`SUMMARY:Stay: Hotel Sol\, Plaza\; Norte`)
    expect(ics).toContain(String.raw`LOCATION:Hotel Sol\, Plaza\; Norte`)
  })

  it('takes LOCATION from the place address when the lodging has one', () => {
    const addresses = new Map([['p-Hotel Sol', 'Calle Mayor 1, Madrid']])
    const ics = unfold(buildIcs(trip(), four, [], { lodgings: [lodging('l1', 'Hotel Sol', [four[0]])], addresses }))
    expect(ics).toContain(String.raw`LOCATION:Calle Mayor 1\, Madrid`)
    expect(ics).not.toContain('LOCATION:Hotel Sol')
  })

  it('names a lodging without a place name with the translated fallback in SUMMARY', () => {
    const ics = unfold(buildIcs(trip(), four, [], { lodgings: [lodging('l1', '', [four[0]])] }))
    expect(ics).toContain('SUMMARY:Stay: Lodging')
    expect(ics).not.toMatch(/^LOCATION:$/m)
  })

  it('writes the lodging summary in German', async () => {
    await i18n.changeLanguage('de')
    const ics = buildIcs(trip(), four, [], { lodgings: [lodging('l1', 'Hotel Sol', [four[0]])] })
    expect(ics).toContain('SUMMARY:Unterkunft: Hotel Sol')
  })
})

describe('buildIcs origin', () => {
  const home = place('Home, Base; 1')
  const three = [
    day({ id: 'd1', position: 0 }),
    day({ id: 'd2', position: 1, stops: [] }),
    day({ id: 'd3', position: 2, stops: [stop('s9', 'Last', 0)] }),
  ]
  const event = (ics: string, uid: string) => unfold(ics).split('BEGIN:VEVENT').find((e) => e.includes(`UID:${uid}@rumbo`)) ?? ''

  it('starts the first day description with Start and ends the last day with Back', () => {
    const ics = buildIcs(trip({ origin: home }), three, [])
    expect(event(ics, 'd1')).toContain(String.raw`DESCRIPTION:Start: Home\, Base\; 1\nSagrada Familia\nPark Güell`)
    expect(event(ics, 'd2')).not.toContain('Start:')
    expect(event(ics, 'd2')).not.toContain('Back:')
    expect(event(ics, 'd3')).toContain(String.raw`DESCRIPTION:Last\nBack: Home\, Base\; 1`)
  })

  it('a one-day trip has both, and no extra event', () => {
    const ics = buildIcs(trip({ origin: home }), [day()], [])
    expect(unfold(ics)).toContain(String.raw`DESCRIPTION:Start: Home\, Base\; 1\nSagrada Familia\nPark Güell\nBack: Home\, Base\; 1`)
    expect(ics.split('BEGIN:VEVENT')).toHaveLength(2)
  })

  it('writes Start and Back even for a day without stops', () => {
    const ics = buildIcs(trip({ origin: home }), [day({ stops: [] })], [])
    expect(unfold(ics)).toContain(String.raw`DESCRIPTION:Start: Home\, Base\; 1\nBack: Home\, Base\; 1`)
  })

  it('writes the labels in German', async () => {
    await i18n.changeLanguage('de')
    const ics = unfold(buildIcs(trip({ origin: place('Zuhause') }), three, []))
    expect(ics).toContain('DESCRIPTION:Start: Zuhause\\nSagrada')
    expect(ics).toContain('Zurück: Zuhause')
  })

  it('is unchanged for a trip without an origin', () => {
    const now = new Date('2027-01-01T00:00:00Z')
    expect(buildIcs(trip({ origin: null }), three, [], { now })).toBe(buildIcs(trip(), three, [], { now }))
    expect(buildIcs(trip(), three, [], { now })).not.toContain('Start:')
  })
})

describe('overnight train in the list zones', () => {
  it('writes DTSTART and DTEND with the start and arrival TZIDs, preferring the booking zone for the start', () => {
    const z = (id: string, timezone: string): PlaceBrief => ({ ...place(id), id, timezone })
    const places = new Map([['lis', z('lis', 'Europe/Lisbon')], ['mad', z('mad', 'Europe/Madrid')]])
    const ics = buildIcs(trip(), [], [
      booking({ type: 'train', starts_at: '2026-11-10T22:10:00Z', ends_at: '2026-11-11T06:05:00Z', start_place_id: 'lis', end_place_id: 'mad' }),
      booking({ id: 'own', type: 'train', starts_at: '2026-11-10T22:10:00Z', ends_at: '2026-11-11T06:05:00Z', timezone: 'Europe/Lisbon', end_place_id: 'mad' }),
    ], { places })
    expect(ics).toContain('DTSTART;TZID=Europe/Lisbon:20261110T221000')
    expect(ics).toContain('DTEND;TZID=Europe/Madrid:20261111T070500')
    expect(ics.split('DTSTART;TZID=Europe/Lisbon:20261110T221000').length).toBe(3)
  })
})

describe('zone precedence', () => {
  it('uses the start place zone before the booking timezone, like the list and the day view', () => {
    const places = new Map([['lis', { ...place('Lisbon'), id: 'lis', timezone: 'Europe/Lisbon' }]])
    const ics = buildIcs(trip(), [], [
      booking({ starts_at: '2026-11-10T22:10:00Z', ends_at: '2026-11-10T23:10:00Z', start_place_id: 'lis', timezone: 'Asia/Tokyo' }),
    ], { places })
    expect(ics).toContain('DTSTART;TZID=Europe/Lisbon:20261110T221000')
    expect(ics).not.toContain('Asia/Tokyo')
  })
})

describe('buildIcs regression guards', () => {
  it('stamps DTSTAMP in UTC basic format from opts.now on every event', () => {
    const now = new Date('2027-01-02T03:04:05Z')
    const ics = buildIcs(trip(), [day()], [booking()], { now })
    expect(ics).toContain('DTSTAMP:20270102T030405Z')
    expect(ics.split('DTSTAMP:20270102T030405Z').length - 1).toBe(2)
    expect(ics).not.toMatch(/DTSTAMP:(?!20270102T030405Z)/)
  })

  it('orders day events by position, not by input array order', () => {
    const ics = lines(buildIcs(trip(), [
      day({ id: 'dB', position: 1, title: 'Second', stops: [] }),
      day({ id: 'dA', position: 0, title: 'First', stops: [] }),
    ], []))
    const summaries = ics.filter((l) => l.startsWith('SUMMARY:'))
    expect(summaries).toEqual(['SUMMARY:Day 1: First', 'SUMMARY:Day 2: Second'])
    const uids = ics.filter((l) => l.startsWith('UID:'))
    expect(uids).toEqual(['UID:dA@rumbo', 'UID:dB@rumbo'])
    expect(ics).toContain('DTSTART;VALUE=DATE:20270501')
  })

  it('orders stops within a day by position in the description', () => {
    const ics = unfold(buildIcs(trip(), [
      day({ stops: [stop('s2', 'Park Güell', 1), stop('s1', 'Sagrada Familia', 0)] }),
    ], []))
    expect(ics).toContain('DESCRIPTION:Sagrada Familia\\nPark Güell')
  })

  it('names a day with no title, no stay and no stops as Day N only', () => {
    const ics = lines(buildIcs(trip(), [day({ title: null, stay_id: null, stops: [] })], []))
    expect(ics).toContain('SUMMARY:Day 1')
    expect(ics.some((l) => l.startsWith('SUMMARY:Day 1:'))).toBe(false)
    expect(ics.some((l) => l.startsWith('DESCRIPTION:'))).toBe(false)
  })

  it('treats a whitespace-only title as untitled', () => {
    const ics = lines(buildIcs(trip(), [day({ title: '   ', stay_id: null, stops: [] })], []))
    expect(ics).toContain('SUMMARY:Day 1')
  })

  it('takes LOCATION from details.address when the booking has no start place', () => {
    const ics = lines(buildIcs(trip(), [], [booking({ details: { address: 'Calle Mayor 1, Madrid' } })]))
    expect(ics).toContain('LOCATION:Calle Mayor 1\\, Madrid')
  })

  it('takes LOCATION from details.pickup_location when there is no address', () => {
    const ics = lines(buildIcs(trip(), [], [booking({ details: { pickup_location: 'Terminal 2, Gate 5' } })]))
    expect(ics).toContain('LOCATION:Terminal 2\\, Gate 5')
  })

  it('prefers details.address over pickup_location when both are set', () => {
    const ics = lines(buildIcs(trip(), [], [booking({ details: { address: 'Calle Mayor 1', pickup_location: 'Dock 3' } })]))
    expect(ics).toContain('LOCATION:Calle Mayor 1')
    expect(ics.some((l) => l.startsWith('LOCATION:Dock'))).toBe(false)
  })

  it('skips an empty address and falls back to pickup_location', () => {
    const ics = lines(buildIcs(trip(), [], [booking({ details: { address: '', pickup_location: 'Dock 3' } })]))
    expect(ics).toContain('LOCATION:Dock 3')
  })

  it('prefers the start place name over details.address for LOCATION', () => {
    const ics = lines(buildIcs(trip(), [], [booking({ start_place_id: 'p-Gare', details: { address: 'Somewhere else' } })], {
      places: new Map([['p-Gare', place('Gare du Nord')]]),
    }))
    expect(ics).toContain('LOCATION:Gare du Nord')
    expect(ics.some((l) => l.startsWith('LOCATION:Somewhere'))).toBe(false)
  })

  it('writes no LOCATION line when the booking has no location at all', () => {
    const ics = lines(buildIcs(trip(), [], [booking({ details: {} })]))
    expect(ics.some((l) => l.startsWith('LOCATION:'))).toBe(false)
  })

  it('falls back to a 1 h end when ends_at is before starts_at', () => {
    const ics = buildIcs(trip(), [], [booking({ ends_at: '2027-05-01T08:00:00Z' })])
    expect(ics).toContain('DTSTART:20270501T083000Z')
    expect(ics).toContain('DTEND:20270501T093000Z')
  })

  it('falls back to a 1 h end when ends_at equals starts_at', () => {
    const ics = buildIcs(trip(), [], [booking({ ends_at: '2027-05-01T08:30:00Z' })])
    expect(ics).toContain('DTEND:20270501T093000Z')
  })

  it('falls back to a 1 h end when ends_at cannot be read', () => {
    const ics = buildIcs(trip(), [], [booking({ ends_at: 'not a date' })])
    expect(ics).toContain('DTEND:20270501T093000Z')
  })
})
