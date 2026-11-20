import { describe, expect, it } from 'vitest'
import type { Booking } from '../bookings/api'
import { transportBounds, transportLines, type TransportPlaceCoord } from './transportLines'

const places = new Map<string, TransportPlaceCoord>([
  ['ham', { name: 'Hamburg', longitude: 9.99, latitude: 53.63, timezone: 'Europe/Berlin' }],
  ['pek', { name: 'Beijing', longitude: 116.4, latitude: 40.08, timezone: 'Asia/Shanghai' }],
  ['muc', { name: 'Munich', longitude: 11.58, latitude: 48.14, timezone: 'Europe/Berlin' }],
])

function booking(over: Partial<Booking>): Booking {
  return {
    id: 'b', version: 1, trip_id: 't', stop_id: null, type: 'flight', provider: null, confirmation_code: null,
    starts_at: null, ends_at: null, start_place_id: null, end_place_id: null, price_minor: null, currency: null,
    details: {}, has_attachment: false, source: 'manual', ...over,
  }
}

const flight = booking({
  id: 'f', type: 'flight', start_place_id: 'ham', end_place_id: 'pek', details: { flight_number: 'LH720' },
  starts_at: '2026-05-01T14:00:00Z', ends_at: '2026-05-02T05:00:00Z',
})
const train = booking({
  id: 'tr', type: 'train', start_place_id: 'ham', end_place_id: 'muc', details: { train_number: 'ICE 1' },
  starts_at: '2026-05-03T08:00:00Z', ends_at: '2026-05-03T12:00:00Z',
})
const trip = { start_date: '2026-05-01' }
const days = [0, 1, 2, 3].map((position) => ({ id: `d${position}`, position }))

describe('transportLines', () => {
  it('draws a flight as a geodesic arc and a train as a straight two-point line, labelled with the number', () => {
    const lines = transportLines([flight, train], places, trip, null)
    const f = lines.find((l) => l.id === 'f')!
    const t = lines.find((l) => l.id === 'tr')!
    expect(f.kind).toBe('flight')
    expect(f.number).toBe('LH720')
    expect(f.segments[0].length).toBeGreaterThan(8)
    expect(f.mid[1]).toBeGreaterThan((53.63 + 40.08) / 2)
    expect(t.kind).toBe('train')
    expect(t.segments).toEqual([[[9.99, 53.63], [11.58, 48.14]]])
    expect(t.mid[0]).toBeCloseTo((9.99 + 11.58) / 2)
  })

  it('shows only the transport of the selected day', () => {
    const ids = (day: (typeof days)[number]) => transportLines([flight, train], places, trip, day).map((l) => l.id)
    expect(ids(days[0])).toEqual(['f'])
    expect(ids(days[1])).toEqual(['f'])
    expect(ids(days[3])).toEqual([])
    expect(ids(days[2])).toEqual(['tr'])
  })

  it('skips bookings without both known places, other types and zero-length ones', () => {
    const lines = transportLines(
      [
        booking({ id: 'x', type: 'flight', start_place_id: 'ham', end_place_id: 'gone' }),
        booking({ id: 'y', type: 'hotel', start_place_id: 'ham', end_place_id: 'muc' }),
        booking({ id: 'z', type: 'train', start_place_id: 'ham', end_place_id: 'ham' }),
        booking({ id: 'w', type: 'bus', start_place_id: null, end_place_id: 'muc' }),
      ],
      places, trip, null,
    )
    expect(lines).toEqual([])
  })
})

describe('transportBounds', () => {
  it('includes both endpoints of every line (Hamburg and Beijing)', () => {
    const points = transportBounds(transportLines([flight], places, trip, null))
    expect(points).toEqual([[9.99, 53.63], [116.4, 40.08]])
  })
})

describe('transportLines across the antimeridian', () => {
  const wide = new Map<string, TransportPlaceCoord>([
    ['tyo', { name: 'Tokyo', longitude: 139.69, latitude: 35.68 }],
    ['lax', { name: 'Los Angeles', longitude: -118.24, latitude: 34.05 }],
  ])

  it('splits a straight ferry line at +-180 and puts the label on the short side', () => {
    const ferry = booking({ id: 'fe', type: 'ferry', start_place_id: 'tyo', end_place_id: 'lax' })
    const [line] = transportLines([ferry], wide, trip, null)
    expect(line.segments).toHaveLength(2)
    expect(line.segments[0].at(-1)![0]).toBe(180)
    expect(line.segments[1][0][0]).toBe(-180)
    expect(line.segments[0].at(-1)![1]).toBeCloseTo(line.segments[1][0][1])
    expect(Math.abs(line.mid[0])).toBeGreaterThan(160)
    expect(Math.abs(line.mid[0])).toBeLessThanOrEqual(180)
  })

  it('keeps a line without a crossing as one segment', () => {
    const [line] = transportLines([train], places, trip, null)
    expect(line.segments).toHaveLength(1)
  })
})
