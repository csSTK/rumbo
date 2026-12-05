import { describe, expect, it } from 'vitest'
import type { Booking } from './api'
import { bookingTitle, coversNight, isTransport, isTravelDay, transportForDay, type TransportPlace } from './transport'

const places = new Map<string, TransportPlace>([
  ['ham', { name: 'Hamburg', timezone: 'Europe/Berlin' }],
  ['pek', { name: 'Beijing', timezone: 'Asia/Shanghai' }],
  ['lax', { name: 'Los Angeles', timezone: 'America/Los_Angeles' }],
  ['nrt', { name: 'Tokyo', timezone: 'Asia/Tokyo' }],
])
const trip = { start_date: '2027-03-10' }

const booking = (over: Partial<Booking>): Booking => ({
  id: 'b1', version: 1, trip_id: 't', stop_id: null, type: 'flight', provider: null, confirmation_code: null,
  starts_at: null, ends_at: null, start_place_id: null, end_place_id: null, price_minor: null, currency: null,
  details: {}, has_attachment: false, source: 'manual', ...over,
})
// 21:30 Berlin (20:30Z) -> next day 14:00 Shanghai (06:00Z)
const hamPek = booking({ starts_at: '2027-03-10T20:30:00Z', ends_at: '2027-03-11T06:00:00Z', start_place_id: 'ham', end_place_id: 'pek', details: { flight_number: 'CA 902' } })
const rows = (b: Booking[], position: number) => transportForDay(b, places, trip, { position })

describe('transportForDay', () => {
  it('places an overnight flight on departure, overnight and arrival days in local dates', () => {
    const d1 = rows([hamPek], 0)
    expect(d1.map((r) => r.role)).toEqual(['departs', 'overnight'])
    expect(d1[0]).toMatchObject({ localTime: '21:30', zone: 'Europe/Berlin', dayOffset: 0, number: 'CA 902', fromName: 'Hamburg', toName: 'Beijing' })
    const d2 = rows([hamPek], 1)
    expect(d2.map((r) => r.role)).toEqual(['arrives'])
    expect(d2[0]).toMatchObject({ localTime: '14:00', zone: 'Asia/Shanghai', dayOffset: 1 })
    expect(rows([hamPek], 2)).toEqual([])
  })

  it('shows a westbound flight arriving at an earlier local time on the same day', () => {
    const b = booking({ starts_at: '2027-03-10T09:00:00Z', ends_at: '2027-03-10T20:00:00Z', start_place_id: 'ham', end_place_id: 'lax' })
    const r = rows([b], 0)
    expect(r.map((x) => x.role)).toEqual(['departs', 'arrives'])
    expect(r[1]).toMatchObject({ localTime: '12:00', dayOffset: 0 })
    expect(coversNight(r)).toBe(false)
  })

  it('puts an arrival before the departure date on the previous day (-1)', () => {
    // departs 10:00 Tokyo on the 11th, lands 21:00 LA on the 10th
    const b = booking({ starts_at: '2027-03-11T01:00:00Z', ends_at: '2027-03-11T04:00:00Z', start_place_id: 'nrt', end_place_id: 'lax' })
    expect(rows([b], 1).map((x) => x.role)).toEqual(['departs'])
    const r = rows([b], 0)
    expect(r.map((x) => x.role)).toEqual(['arrives'])
    expect(r[0].dayOffset).toBe(-1)
  })

  it('covers every night of a multi-day ferry', () => {
    const b = booking({ type: 'ferry', starts_at: '2027-03-10T10:00:00Z', ends_at: '2027-03-13T10:00:00Z', start_place_id: 'ham', end_place_id: 'ham', details: { route_number: 'F7' } })
    expect(rows([b], 1).map((r) => r.role)).toEqual(['overnight'])
    expect(rows([b], 1)[0]).toMatchObject({ dayOffset: 1, number: 'F7' })
    expect(rows([b], 3).map((r) => r.role)).toEqual(['arrives'])
  })

  it('gives the same days regardless of the viewer time zone', () => {
    const original = process.env.TZ
    const results: string[] = []
    for (const tz of ['Pacific/Auckland', 'America/New_York']) {
      process.env.TZ = tz
      results.push(JSON.stringify([0, 1, 2].map((p) => rows([hamPek], p).map((r) => [r.role, r.localTime, r.dayOffset]))))
    }
    process.env.TZ = original
    expect(results[0]).toBe(results[1])
  })

  it('reads train numbers, bus lines and tolerates a missing ferry number', () => {
    const train = booking({ type: 'train', starts_at: '2027-03-10T08:00:00Z', ends_at: '2027-03-10T10:00:00Z', start_place_id: 'ham', end_place_id: 'ham', details: { train_number: 'ICE 1' } })
    const bus = { ...train, id: 'b2', type: 'bus', details: { line: '42' } }
    const ferry = { ...train, id: 'b3', type: 'ferry', details: {} }
    expect(rows([train, bus, ferry], 0).filter((r) => r.role === 'departs').map((r) => r.number)).toEqual(['ICE 1', '42', null])
  })

  it('skips bookings without times or places, non-transport and unknown places', () => {
    const ok = { starts_at: '2027-03-10T08:00:00Z', ends_at: '2027-03-10T10:00:00Z', start_place_id: 'ham', end_place_id: 'pek' }
    expect(rows([booking({ ...ok, starts_at: null }), booking({ ...ok, ends_at: null }), booking({ ...ok, start_place_id: null }), booking({ ...ok, end_place_id: 'unknown' }), booking({ ...ok, type: 'accommodation' })], 0)).toEqual([])
  })

  it('falls back to the device zone for an unknown place zone', () => {
    const original = process.env.TZ
    process.env.TZ = 'Asia/Tokyo'
    try {
      const badPlaces = new Map<string, TransportPlace>([
        ['ham', { name: 'Hamburg', timezone: 'Not/AZone' }],
        ['pek', places.get('pek') as TransportPlace],
      ])
      // 20:30Z is 05:30 on the 11th in Tokyo (the device zone); the device date decides the day
      const r = transportForDay([hamPek], badPlaces, trip, { position: 1 })
      expect(r.find((x) => x.role === 'departs')).toMatchObject({ localTime: '05:30', zone: null, dayOffset: 0 })
    } finally {
      process.env.TZ = original
    }
  })

  it('returns nothing without a trip start date', () => {
    expect(transportForDay([hamPek], places, { start_date: null }, { position: 0 })).toEqual([])
  })
})

describe('isTransport / isTravelDay / coversNight', () => {
  it('knows transport types', () => {
    expect(['flight', 'train', 'bus', 'ferry'].every((type) => isTransport({ type }))).toBe(true)
    expect(isTransport({ type: 'accommodation' })).toBe(false)
  })

  it('is a travel day only outside a stay with transport', () => {
    const r = rows([hamPek], 0)
    expect(isTravelDay({ stay_id: null }, r)).toBe(true)
    expect(isTravelDay({ stay_id: 's1' }, r)).toBe(false)
    expect(isTravelDay({ stay_id: null }, [])).toBe(false)
    expect(coversNight(r)).toBe(true)
  })
})

describe('bookingTitle', () => {
  const lisPor = new Map<string, TransportPlace>([['lis', { name: 'Lisboa' }], ['por', { name: 'Porto' }]])
  const train = booking({ type: 'train', provider: 'CP', start_place_id: 'lis', end_place_id: 'por', details: { train_number: 'IC 521' } })

  it('shows number and route for a transport booking', () => {
    expect(bookingTitle(train, lisPor)).toBe('IC 521 · Lisboa → Porto')
  })

  it('shows the route alone without a number', () => {
    expect(bookingTitle({ ...train, details: {} }, lisPor)).toBe('Lisboa → Porto')
  })

  it('falls back to the provider, then the type, without both places', () => {
    expect(bookingTitle(train, new Map())).toBe('CP')
    expect(bookingTitle({ ...train, provider: null }, undefined)).toBe('Train')
    expect(bookingTitle({ ...train, end_place_id: null }, lisPor)).toBe('CP')
  })

  it('keeps the provider for bookings that are not transport', () => {
    expect(bookingTitle({ ...train, type: 'accommodation', provider: 'Hotel X' }, lisPor)).toBe('Hotel X')
  })
})
