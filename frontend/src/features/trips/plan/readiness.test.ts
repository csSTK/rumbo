import { describe, expect, it } from 'vitest'
import type { Booking } from '../../bookings/api'
import type { TransportRow } from '../../bookings/transport'
import type { Day, PlaceBrief, Stay } from '../api'
import { computeReadiness, gapBounds, gapRows, transferRows } from './readiness'

const place = (id: string, name: string): PlaceBrief => ({ id, name, latitude: 0, longitude: 0, country_code: 'CN', timezone: null })
const home = place('home', 'Berlin')

function day(position: number, extra: Partial<Day> = {}): Day {
  return { id: `d${position}`, trip_id: 't', position, title: null, notes: null, overnight_stop_id: null, stay_id: null, lodging_id: null, version: 1, stops: [], ...extra }
}
function stay(id: string, name: string, days: Day[]): Stay {
  return { id, trip_id: 't', place_id: id, place: place(id, name), position: 0, nights: days.length, notes: null, version: 1, days }
}
const row = (role: TransportRow['role'], ends: { start?: string; end?: string } = {}): TransportRow => ({ booking: { id: `b-${role}`, start_place_id: ends.start ?? null, end_place_id: ends.end ?? null } as Booking, role, localTime: '10:00', zone: null, dayOffset: 0, number: null, fromName: null, toName: null })
const rowsOf = (entries: Record<string, TransportRow['role'][]>) => new Map(Object.entries(entries).map(([id, roles]) => [id, roles.map((r) => row(r))]))

describe('computeReadiness', () => {
  it('is 100% for a complete trip', () => {
    // Beijing d0,d1 (lodging), flight on d2 (departs from Beijing stay's last... d2 is Xian), last day d3
    const d = [day(0, { lodging_id: 'l1', stay_id: 'a' }), day(1, { lodging_id: 'l1', stay_id: 'a' }), day(2, { lodging_id: 'l2', stay_id: 'b' }), day(3, { stay_id: 'b' })]
    const stays = [stay('a', 'Beijing', [d[0], d[1]]), stay('b', 'Xian', [d[2], d[3]])]
    const r = computeReadiness({ days: d, stays, transport: rowsOf({ d1: ['departs'], d2: ['arrives'] }), origin: null, startDate: null })
    expect(r.percent).toBe(100)
    expect(r.nights).toBe(3)
    expect(r.nightsCovered).toBe(3)
    expect(r.transfers).toBe(1)
    expect(r.transfersCovered).toBe(1)
    expect(r.firstUncoveredNight).toBeNull()
    expect(r.firstOpenGap).toBeNull()
  })

  it('has no percentage for a trip without stays', () => {
    const r = computeReadiness({ days: [day(0), day(1)], stays: [], transport: new Map(), origin: home, startDate: null })
    expect(r.hasStays).toBe(false)
    expect(r.percent).toBeNull()
  })

  it('computes the exact percentage for a China-like trip with open lodging and transfers', () => {
    // d0-d1 Beijing (d1 lodged), d2-d3 Xian, d4-d5 Shanghai, d6 last. Origin Berlin. Flight Berlin->Beijing booked only.
    const d = [0, 1, 2, 3, 4, 5, 6].map((p) => day(p))
    d[1] = day(1, { lodging_id: 'l' })
    d[5] = day(5, { overnight_stop_id: 's' })
    const stays = [stay('a', 'Beijing', [d[0], d[1]]), stay('b', 'Xian', [d[2], d[3]]), stay('c', 'Shanghai', [d[4], d[5], d[6]])]
    const r = computeReadiness({ days: d, stays, transport: rowsOf({ d0: ['arrives'] }), origin: home, startDate: '2027-04-01' })
    // nights d0..d5 = 6, covered d1 and d5 = 2; transfers: origin->a, a->b, b->c, c->origin = 4, covered 1
    expect(r.nights).toBe(6)
    expect(r.nightsCovered).toBe(2)
    expect(r.transfers).toBe(4)
    expect(r.transfersCovered).toBe(1)
    expect(r.nightsOpen).toBe(4)
    expect(r.transfersOpen).toBe(3)
    expect(r.percent).toBe(30) // 3 / 10
    expect(r.firstUncoveredNight).toEqual({ first: 'd0', last: 'd0' })
    expect(r.firstOpenGap?.defaults.from?.name).toBe('Beijing')
    expect(r.firstOpenGap?.defaults.to?.name).toBe('Xian')
    expect(r.firstOpenGap?.defaults.date).toBe('2027-04-02')
  })

  it('counts a night covered by overnight transport', () => {
    const d = [day(0), day(1), day(2)]
    const stays = [stay('a', 'Beijing', d)]
    const r = computeReadiness({ days: d, stays, transport: rowsOf({ d0: ['departs', 'overnight'] }), origin: null, startDate: null })
    expect(r.nights).toBe(2)
    expect(r.nightsCovered).toBe(1)
  })

  it('does not count the last day or a sleep stop day wrongly, matching no_overnight', () => {
    const sleep = { kind: 'sleep' } as Day['stops'][number]
    const d = [day(0, { stops: [sleep] }), day(1), day(2)]
    const r = computeReadiness({ days: d, stays: [stay('a', 'X', d)], transport: new Map(), origin: null, startDate: null })
    // no_overnight warns on d1 only (d0 sleeps, d2 is last)
    expect(r.nights).toBe(2)
    expect(r.nightsOpen).toBe(1)
    expect(r.firstUncoveredNight).toEqual({ first: 'd1', last: 'd1' })
  })

  it('does not count days without stops against the percentage but reports them', () => {
    const stop = { kind: 'sight' } as Day['stops'][number]
    const d = [day(0, { stops: [stop], lodging_id: 'l' }), day(1, { lodging_id: 'l' }), day(2)]
    const r = computeReadiness({ days: d, stays: [stay('a', 'X', d)], transport: new Map(), origin: null, startDate: null })
    expect(r.emptyDays).toBe(2)
    expect(r.percent).toBe(100)
  })

  it('extends the lodging default over consecutive uncovered nights of the same stay', () => {
    const d = [day(0, { lodging_id: 'l' }), day(1), day(2), day(3, { lodging_id: 'm' }), day(4)]
    const r = computeReadiness({ days: d, stays: [stay('a', 'X', d)], transport: new Map(), origin: null, startDate: null })
    expect(r.firstUncoveredNight).toEqual({ first: 'd1', last: 'd2' })
  })
})

describe('origin transfers (strict)', () => {
  // d0 travel day (no stay), Beijing d1-d2, d3 Xian (last), d4 travel day after; origin Berlin.
  const d = [0, 1, 2, 3, 4].map((p) => day(p, { lodging_id: 'l' }))
  const stays = [stay('a', 'Beijing', [d[1], d[2]]), stay('b', 'Xian', [d[3]])]
  const calc = (transport: Map<string, TransportRow[]>, days = d, st = stays) => computeReadiness({ days, stays: st, transport, origin: home, startDate: null })
  const at = (id: string, rows: TransportRow[]) => new Map([[id, rows]])

  it('does not count a day-trip ferry on the travel day before the first stay as the outbound transfer', () => {
    const r = calc(at('d0', [row('departs', { start: 'x', end: 'y' }), row('arrives', { start: 'x', end: 'y' })]))
    expect(r.transfers).toBe(3)
    expect(r.transfersCovered).toBe(0)
  })

  it('counts an arrival on the first stay first day', () => {
    const r = calc(at('d1', [row('arrives', { end: 'zzz' })]))
    expect(r.transfersCovered).toBe(1)
  })

  it('counts an arrival at the first stay place on an earlier travel day', () => {
    const r = calc(at('d0', [row('arrives', { end: 'a' })]))
    expect(r.transfersCovered).toBe(1)
  })

  it('does not count a departure on the first stay first day as the outbound transfer', () => {
    const r = calc(at('d1', [row('departs', { end: 'a' })]))
    expect(r.transfersCovered).toBe(0)
  })

  it('does not count an unrelated arrival after the last stay as the return', () => {
    const r = calc(at('d4', [row('arrives', { start: 'q', end: 'b' }), row('overnight')]))
    expect(r.transfersCovered).toBe(0)
  })

  it('counts a departure on the last stay last day for the return', () => {
    expect(calc(at('d3', [row('departs', { start: 'zzz' })])).transfersCovered).toBe(1)
  })

  it('counts a departure from the last stay place on a later travel day', () => {
    expect(calc(at('d4', [row('departs', { start: 'b' })])).transfersCovered).toBe(1)
  })

  it('does not count a day-trip ferry on a travel day after the last stay as the return', () => {
    expect(calc(at('d4', [row('departs', { start: 'x', end: 'y' })])).transfersCovered).toBe(0)
  })

  describe('overnight outbound flight (stay from day 1)', () => {
    const e = [0, 1, 2].map((p) => day(p, { lodging_id: 'l' }))
    const tokyo = [stay('a', 'Tokyo', e)]
    const run = (m: Map<string, TransportRow[]>) => calc(m, e, tokyo)

    it('counts a flight that departs day 1 and lands day 2 at the stay place as the outbound transfer', () => {
      const m = new Map([['d0', [row('departs', { start: 'home', end: 'a' })]], ['d1', [row('arrives', { start: 'home', end: 'a' })]]])
      expect(transferRows(e, m, tokyo, tokyo[0]).map((r) => r.day.id)).toEqual(['d1'])
      expect(run(m).firstOpenGap?.next ?? null).toBeNull()
      expect(run(m).transfersCovered).toBe(1)
    })

    it('does not count an unrelated ferry arrival on a later day of the stay', () => {
      const m = new Map([['d1', [row('arrives', { start: 'x', end: 'y' })]]])
      expect(run(m).transfersCovered).toBe(0)
    })

    it('does not count an arrival at the stay place after the stay ends', () => {
      const f = [0, 1, 2, 3].map((p) => day(p, { lodging_id: 'l' }))
      const s = [stay('a', 'Tokyo', [f[0], f[1]]), stay('b', 'Kyoto', [f[2], f[3]])]
      expect(calc(new Map([['d3', [row('arrives', { end: 'a' })]]]), f, s).transfersCovered).toBe(0)
    })
  })

  it('covers both ends for a trip whose first stay starts on day 1', () => {
    const e = [day(0, { lodging_id: 'l' }), day(1, { lodging_id: 'l' })]
    const r = calc(new Map([['d0', [row('arrives')]], ['d1', [row('departs')]]]), e, [stay('a', 'Beijing', e)])
    expect(r.transfers).toBe(2)
    expect(r.transfersCovered).toBe(2)
  })
})

describe('transferRows', () => {
  const d = [0, 1, 2].map((p) => day(p))
  const stays = [stay('a', 'Beijing', [d[1]])]
  it('keeps every row between stays but only matching rows on the origin gaps', () => {
    const two = [stay('a', 'A', [d[0]]), stay('b', 'B', [d[1], d[2]])]
    const t = new Map([['d0', [row('departs'), row('overnight')]], ['d1', [row('arrives')]]])
    expect(transferRows(d, t, two, two[1]).map((r) => r.row.role)).toEqual(['departs', 'overnight', 'arrives'])
    const ferry = new Map([['d0', [row('departs', { start: 'x', end: 'y' })]], ['d2', [row('arrives', { end: 'a' }), row('departs', { start: 'x' })]]])
    expect(transferRows(d, ferry, stays, stays[0])).toEqual([])
    expect(transferRows(d, ferry, stays, null)).toEqual([])
    expect(transferRows(d, new Map([['d1', [row('arrives', { end: 'q' })]]]), stays, stays[0]).map((r) => r.day.id)).toEqual(['d1'])
  })
})

describe('gapBounds and gapRows', () => {
  const d = [0, 1, 2, 3].map((p) => day(p))
  const stays = [stay('a', 'Beijing', [d[0], d[1]]), stay('b', 'Xian', [d[2], d[3]])]

  it('bounds a gap by the last day before and the first day after it, open at the origin ends', () => {
    expect(gapBounds(stays, stays[0])).toEqual({ from: null, to: 0 })
    expect(gapBounds(stays, stays[1])).toEqual({ from: 1, to: 2 })
    expect(gapBounds(stays, null)).toEqual({ from: 3, to: null })
  })

  it('returns the rows of the gap with their day, honouring the boundary roles', () => {
    const transport = rowsOf({ d0: ['arrives'], d1: ['departs', 'arrives'], d2: ['arrives', 'departs'] })
    const rows = gapRows(d, transport, 1, 2)
    expect(rows.map((r) => `${r.day.id}:${r.row.role}`)).toEqual(['d1:departs', 'd2:arrives'])
  })
})
