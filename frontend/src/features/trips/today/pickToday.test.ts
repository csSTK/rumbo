import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Day, Stop } from '../api'
import { calendarDate } from '../../../shared/dates/calendar'
import { localClock, mapsUrl, transitUrl, nextStopIndex, pickToday } from './pickToday'

function stop(id: string, placeId: string): Stop {
  return {
    id, day_id: 'x', position: 0, place_id: placeId, kind: 'sight', planned_arrival: null,
    planned_departure: null, duration_minutes: null, notes: null, source: 'manual', version: 1,
    place: { id: placeId, name: id, longitude: 0, latitude: 0, country_code: 'PT', timezone: null },
  }
}
function day(position: number, stops: Stop[] = []): Day {
  return { id: `d${position}`, trip_id: 't', position, title: null, notes: null, overnight_stop_id: null, version: 1, stops }
}
// The device-zone fallback depends on the machine, so pin it.
const deviceTz = process.env.TZ
beforeAll(() => {
  process.env.TZ = 'UTC'
})
afterAll(() => {
  if (deviceTz === undefined) delete process.env.TZ
  else process.env.TZ = deviceTz
})
const trip = (start: string | null, end: string | null) => ({ start_date: start, end_date: end })
const at = (iso: string) => new Date(iso)

describe('calendarDate / localClock', () => {
  it('uses the given time zone, not the device one', () => {
    // 23:30 UTC on Jun 1 is already Jun 2 in Lisbon (UTC+1) and Jun 1 in New York.
    expect(calendarDate(at('2027-06-01T23:30:00Z'), 'Europe/Lisbon')).toBe('2027-06-02')
    expect(calendarDate(at('2027-06-01T23:30:00Z'), 'America/New_York')).toBe('2027-06-01')
  })
  it('flips exactly at local midnight', () => {
    expect(calendarDate(at('2027-06-01T22:59:59Z'), 'Europe/Lisbon')).toBe('2027-06-01')
    expect(calendarDate(at('2027-06-01T23:00:00Z'), 'Europe/Lisbon')).toBe('2027-06-02')
  })
  it('follows DST changes (New York, fall back Nov 7 2027)', () => {
    // 05:59Z is 01:59 EDT on Nov 7; 06:00Z is 01:00 EST (the hour repeats), still Nov 7.
    expect(calendarDate(at('2027-11-07T05:59:00Z'), 'America/New_York')).toBe('2027-11-07')
    expect(calendarDate(at('2027-11-07T06:00:00Z'), 'America/New_York')).toBe('2027-11-07')
    expect(calendarDate(at('2027-11-08T04:59:00Z'), 'America/New_York')).toBe('2027-11-07')
    expect(calendarDate(at('2027-11-08T05:00:00Z'), 'America/New_York')).toBe('2027-11-08')
  })
  it('falls back to the device zone for a missing or invalid zone', () => {
    const now = at('2027-06-01T12:00:00Z')
    expect(calendarDate(now, null)).toBe(calendarDate(now, undefined))
    expect(calendarDate(now, 'Not/AZone')).toBe(calendarDate(now, null))
  })
  it('reports the local clock as minutes since midnight', () => {
    expect(localClock(at('2027-06-01T12:30:00Z'), 'Europe/Lisbon')).toBe(13 * 60 + 30)
    expect(localClock(at('2027-06-01T23:00:00Z'), 'Europe/Lisbon')).toBe(0)
  })
})

describe('pickToday', () => {
  const lisbon = (id: string) => new Map([[id, 'Europe/Lisbon']])
  const days = [day(0, [stop('a', 'pa')]), day(1, [stop('b', 'pb')]), day(2, [stop('c', 'pc')])]
  const zones = new Map([['pa', 'Europe/Lisbon'], ['pb', 'Europe/Lisbon'], ['pc', 'Europe/Lisbon']])

  it('picks day 1 on the start date and the last day on the end date', () => {
    const first = pickToday(trip('2027-06-01', '2027-06-03'), days, at('2027-06-01T10:00:00Z'), zones)
    expect(first).toMatchObject({ status: 'today', date: '2027-06-01' })
    expect(first.status === 'today' && first.day?.id).toBe('d0')
    const last = pickToday(trip('2027-06-01', '2027-06-03'), days, at('2027-06-03T10:00:00Z'), zones)
    expect(last.status === 'today' && last.day?.id).toBe('d2')
  })

  it('is before the trip one local minute before the start date, in the stop time zone', () => {
    // Lisbon is UTC+1 in June: 22:59Z on May 31 is 23:59 local.
    const before = pickToday(trip('2027-06-01', '2027-06-03'), days, at('2027-05-31T22:59:00Z'), zones)
    expect(before).toMatchObject({ status: 'before', daysUntil: 1 })
    const started = pickToday(trip('2027-06-01', '2027-06-03'), days, at('2027-05-31T23:00:00Z'), zones)
    expect(started.status).toBe('today')
  })

  it('is after the trip just past local midnight of the last night', () => {
    expect(pickToday(trip('2027-06-01', '2027-06-03'), days, at('2027-06-03T22:59:00Z'), zones).status).toBe('today')
    expect(pickToday(trip('2027-06-01', '2027-06-03'), days, at('2027-06-03T23:00:00Z'), zones).status).toBe('after')
  })

  it('uses the zone of the day the trip is in when the first day is elsewhere', () => {
    // Day 1 Lisbon, day 2 Auckland (UTC+12). 13:00Z is Jun 1 14:00 in Lisbon: still day 1, where the traveller is.
    const mixed = [day(0, [stop('a', 'pa')]), day(1, [stop('n', 'pn')])]
    const z = new Map([['pa', 'Europe/Lisbon'], ['pn', 'Pacific/Auckland']])
    const still = pickToday(trip('2027-06-01', '2027-06-02'), mixed, at('2027-06-01T13:00:00Z'), z)
    expect(still.status === 'today' && still.day?.id).toBe('d0')
    const r = pickToday(trip('2027-06-01', '2027-06-02'), mixed, at('2027-06-01T23:30:00Z'), z)
    expect(r.status === 'today' && r.day?.id).toBe('d1')
    expect(r.status === 'today' && r.timeZone).toBe('Pacific/Auckland')
  })

  it('falls back to the device zone when no stop has a zone (documented fallback)', () => {
    const r = pickToday(trip('2027-06-01', '2027-06-03'), days, at('2027-06-02T12:00:00Z'), new Map())
    expect(r.status === 'today' && r.day?.id).toBe('d1')
    expect(r.status === 'today' && r.timeZone).toBeNull()
  })

  it('is "today" with no day when the date is in range but nothing is planned', () => {
    const r = pickToday(trip('2027-06-01', '2027-06-05'), days, at('2027-06-05T12:00:00Z'), lisbon('pa'))
    expect(r).toMatchObject({ status: 'today', day: null })
  })

  it('keeps counting whole calendar days across a DST change (Lisbon, clocks forward 2027-03-28)', () => {
    const week = [0, 1, 2, 3].map((i) => day(i, [stop(`s${i}`, `p${i}`)]))
    const z = new Map(week.map((d) => [d.stops[0].place_id, 'Europe/Lisbon']))
    const t = trip('2027-03-27', '2027-03-30')
    // 28th: 00:00-01:00 WET, then 02:00 WEST. 23:59 WEST on the 28th is 22:59Z.
    const late = pickToday(t, week, at('2027-03-28T22:59:00Z'), z)
    expect(late.status === 'today' && late.day?.position).toBe(1)
    const midnight = pickToday(t, week, at('2027-03-28T23:00:00Z'), z)
    expect(midnight.status === 'today' && midnight.day?.position).toBe(2)
    // The short day itself: 00:30 WET on the 28th is still day 2.
    const short = pickToday(t, week, at('2027-03-28T00:30:00Z'), z)
    expect(short.status === 'today' && short.day?.position).toBe(1)
  })

  it('has no dates without a start date', () => {
    expect(pickToday(trip(null, null), days, at('2027-06-01T12:00:00Z'), zones).status).toBe('no-dates')
  })

  it('treats a single-date trip (no end) as bounded by its days', () => {
    expect(pickToday(trip('2027-06-01', null), days, at('2027-06-03T12:00:00Z'), zones).status).toBe('today')
    expect(pickToday(trip('2027-06-01', null), days, at('2027-06-04T12:00:00Z'), zones).status).toBe('after')
  })
})

describe('nextStopIndex', () => {
  const etas = (rows: [string | null, string | null][]) =>
    rows.map(([arrival, departure]) => ({ arrival, departure }))
  it('is the first stop not yet left', () => {
    const e = etas([['09:00:00', '10:00:00'], ['11:00:00', '12:00:00'], ['13:00:00', null]])
    expect(nextStopIndex(e, 9 * 60)).toBe(0)
    expect(nextStopIndex(e, 10 * 60 + 30)).toBe(1)
    expect(nextStopIndex(e, 12 * 60)).toBe(2)
  })
  it('is null once every stop is behind us', () => {
    expect(nextStopIndex(etas([['09:00:00', '10:00:00']]), 11 * 60)).toBeNull()
  })
  it('is the first stop when no times are known', () => {
    expect(nextStopIndex(etas([[null, null], [null, null]]), 11 * 60)).toBe(0)
  })
  it('skips an untimed stop before a stop already left', () => {
    const e = etas([[null, null], ['11:00:00', '12:00:00'], ['13:00:00', '14:00:00']])
    expect(nextStopIndex(e, 13 * 60)).toBe(2)
    expect(nextStopIndex(e, 9 * 60)).toBe(0)
  })
  it('keeps a stop whose departure is past midnight ahead', () => {
    const e = [{ arrival: '20:00:00', departure: '08:00:00', next_day: true }]
    expect(nextStopIndex([{ arrival: '10:00:00', departure: '12:00:00' }, ...e], 13 * 60)).toBe(1)
  })
  it('keeps a next-day arrival ahead in the evening', () => {
    expect(nextStopIndex([{ arrival: '00:30:00', departure: null, next_day: true }], 22 * 60)).toBe(0)
  })
  it('keeps a same-day arrival with a next-day departure ahead', () => {
    expect(nextStopIndex([{ arrival: "23:30:00", departure: "00:30:00", next_day: true }], 23 * 60 + 45)).toBe(0)
  })
})

describe('mapsUrl', () => {
  it('builds a https directions link from coordinates only', () => {
    expect(mapsUrl(38.7223, -9.1393)).toBe('https://www.google.com/maps/dir/?api=1&destination=38.7223%2C-9.1393')
  })
  it('refuses non-finite or out-of-range coordinates', () => {
    expect(mapsUrl(NaN, 0)).toBeNull()
    expect(mapsUrl(91, 0)).toBeNull()
    expect(mapsUrl(0, 181)).toBeNull()
    expect(mapsUrl('1;javascript:alert(1)' as unknown as number, 0)).toBeNull()
  })
})

describe('pickToday on a travel day', () => {
  const arrival = { at: at('2027-06-01T17:00:00Z'), zone: 'Asia/Shanghai' } // 01:00 in Beijing on Jun 2
  it('uses the arrival zone once the transport has arrived', () => {
    // 18:00 UTC on Jun 1 is still Jun 1 on the device, but already 02:00 on Jun 2 in Beijing, after the arrival.
    const r = pickToday(trip('2027-06-01', '2027-06-04'), [day(0), day(1)], at('2027-06-01T18:00:00Z'), new Map(), [arrival])
    expect(r).toMatchObject({ status: 'today', date: '2027-06-02', dayIndex: 1, timeZone: 'Asia/Shanghai' })
  })
  it('keeps the device zone before the arrival', () => {
    const r = pickToday(trip('2027-06-01', '2027-06-04'), [day(0), day(1)], at('2027-06-01T12:00:00Z'), new Map(), [arrival])
    expect(r).toMatchObject({ status: 'today', timeZone: null })
  })
})

describe('transitUrl', () => {
  it('builds a transit directions link from two points', () => {
    expect(transitUrl({ latitude: 38.7, longitude: -9.1 }, { latitude: 38.8, longitude: -9.2 })).toBe(
      'https://www.google.com/maps/dir/?api=1&origin=38.7%2C-9.1&destination=38.8%2C-9.2&travelmode=transit',
    )
  })
  it('refuses missing, non-finite or out-of-range points', () => {
    const ok = { latitude: 1, longitude: 2 }
    expect(transitUrl(null, ok)).toBeNull()
    expect(transitUrl(ok, undefined)).toBeNull()
    expect(transitUrl({ latitude: NaN, longitude: 0 }, ok)).toBeNull()
    expect(transitUrl(ok, { latitude: 0, longitude: 181 })).toBeNull()
    expect(transitUrl({ latitude: 91, longitude: 0 }, ok)).toBeNull()
    expect(transitUrl({ latitude: '1' as unknown as number, longitude: 0 }, ok)).toBeNull()
  })
})
