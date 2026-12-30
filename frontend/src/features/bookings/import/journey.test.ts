import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Draft } from './api'
import { buildImportModel, tripFit, type DraftInput } from './journey'

const ZONES: Record<string, string> = {
  Hamburg: 'Europe/Berlin',
  Istanbul: 'Europe/Istanbul',
  Beijing: 'Asia/Shanghai',
  Berlin: 'Europe/Berlin',
  Paris: 'Europe/Paris',
  Rome: 'Europe/Rome',
}

const place = (name: string | null) => (name ? { id: name.toLowerCase(), name, timezone: ZONES[name] ?? null } : null)

const draft = (index: number, over: Partial<DraftInput & Draft> = {}): DraftInput & Draft => ({
  index, type: 'flight', provider: null, confirmation_code: 'T7QK2M', starts_at: null, ends_at: null,
  start_location: null, end_location: null, start_place_id: null, end_place_id: null, price_minor: null, currency: null,
  details: {}, trip_id: null, notes: [], confirmed_booking_id: null, dismissed: false, ...over,
})

/** A leg between two named places; times are ISO strings with their own offset. */
const leg = (index: number, from: string | null, to: string | null, starts: string | null, ends: string | null, over: Partial<DraftInput & Draft> = {}) =>
  draft(index, {
    start_location: from, end_location: to, start_place: place(from), end_place: place(to),
    start_place_id: place(from)?.id ?? null, end_place_id: place(to)?.id ?? null, starts_at: starts, ends_at: ends, ...over,
  })

const hamIst = (i: number, over: Partial<Draft> = {}) => leg(i, 'Hamburg', 'Istanbul', '2027-04-02T14:55:00+02:00', '2027-04-02T19:10:00+03:00', over)
const istPek = (i: number, over: Partial<Draft> = {}) => leg(i, 'Istanbul', 'Beijing', '2027-04-02T23:55:00+03:00', '2027-04-03T13:55:00+08:00', over)
const pekIst = (i: number, over: Partial<Draft> = {}) => leg(i, 'Beijing', 'Istanbul', '2027-04-17T00:30:00+08:00', '2027-04-17T05:50:00+03:00', over)
const istHam = (i: number, over: Partial<Draft> = {}) => leg(i, 'Istanbul', 'Hamburg', '2027-04-17T08:25:00+03:00', '2027-04-17T10:50:00+02:00', over)
const roundTrip = () => [pekIst(0), hamIst(1), istHam(2), istPek(3)]

/** Journeys as "direction:draft,indexes" for compact assertions. */
const shape = (drafts: Draft[]) =>
  buildImportModel(drafts).tickets.map((t) => t.journeys.map((j) => `${j.direction ?? '-'}:${j.legs.map((l) => l.draft.index).join(',')}`))

describe('buildImportModel journeys', () => {
  it('reads a shuffled return ticket with connections as one ticket with Outbound and Return', () => {
    const model = buildImportModel(roundTrip())
    expect(model.singles).toEqual([])
    expect(model.tickets).toHaveLength(1)
    const [ticket] = model.tickets
    expect(ticket.code).toBe('T7QK2M')
    expect(ticket.legs.map((l) => l.draft.index)).toEqual([1, 3, 0, 2])
    const [out, back] = ticket.journeys
    expect(out).toMatchObject({ direction: 'outbound', changes: 1, from: { name: 'Hamburg' }, to: { name: 'Beijing' } })
    expect(back).toMatchObject({ direction: 'return', changes: 1, from: { name: 'Beijing' }, to: { name: 'Hamburg' } })
    expect(out.connections).toEqual([{ minutes: 285, at: { id: 'istanbul', name: 'Istanbul' } }])
    expect(back.connections).toEqual([{ minutes: 155, at: { id: 'istanbul', name: 'Istanbul' } }])
    // 12:55Z -> next day 05:55Z; 16:30Z (Apr 16) -> 08:50Z (Apr 17)
    expect(out).toMatchObject({ durationMinutes: 1020, startDate: '2027-04-02', endDate: '2027-04-03', dayOffset: 1 })
    expect(back).toMatchObject({ durationMinutes: 980, startDate: '2027-04-17', endDate: '2027-04-17', dayOffset: 0 })
    expect(out.legs[1]).toMatchObject({ durationMinutes: 540, dayOffset: 1, startZone: 'Europe/Istanbul', endZone: 'Asia/Shanghai' })
  })

  it('takes the end zone from the start zone, then the draft zone, when the place has none', () => {
    const d = leg(0, 'Hamburg', null, '2027-04-02T14:55:00+02:00', '2027-04-02T16:00:00+02:00')
    expect(buildImportModel([d]).tickets[0].legs[0]).toMatchObject({ startZone: 'Europe/Berlin', endZone: 'Europe/Berlin' })
    const e = draft(0, { timezone: 'Asia/Tokyo', starts_at: '2027-04-02T23:30:00Z', ends_at: '2027-04-03T01:00:00Z' })
    expect(buildImportModel([e]).tickets[0].legs[0]).toMatchObject({ startZone: 'Asia/Tokyo', endZone: 'Asia/Tokyo', startDate: '2027-04-03', dayOffset: 0 })
  })

  it('heads a one-way journey by its route, without a direction', () => {
    expect(shape([hamIst(0), istPek(1)])).toEqual([['-:0,1']])
  })

  it('gives an open jaw two journeys without a direction', () => {
    expect(shape([hamIst(0), leg(1, 'Rome', 'Berlin', '2027-04-10T10:00:00Z', '2027-04-10T12:00:00Z')])).toEqual([['-:0', '-:1']])
  })

  it('gives a multi-city ticket one journey per stop-over without directions', () => {
    const drafts = [
      leg(0, 'Hamburg', 'Paris', '2027-04-01T08:00:00Z', '2027-04-01T09:30:00Z'),
      leg(1, 'Paris', 'Rome', '2027-04-05T08:00:00Z', '2027-04-05T10:00:00Z'),
      leg(2, 'Rome', 'Hamburg', '2027-04-09T08:00:00Z', '2027-04-09T10:00:00Z'),
    ]
    expect(shape(drafts)).toEqual([['-:0', '-:1', '-:2']])
  })

  it('splits a same-day return at its longest gap', () => {
    const drafts = [
      leg(0, 'Hamburg', 'Berlin', '2027-04-01T06:00:00Z', '2027-04-01T07:00:00Z', { type: 'train' }),
      leg(1, 'Berlin', 'Paris', '2027-04-01T08:00:00Z', '2027-04-01T09:00:00Z', { type: 'train' }),
      leg(2, 'Paris', 'Hamburg', '2027-04-01T18:00:00Z', '2027-04-01T20:00:00Z', { type: 'train' }),
    ]
    expect(shape(drafts)).toEqual([['outbound:0,1', 'return:2']])
  })

  it('compares places by normalised text when there is no place id', () => {
    const bare = (i: number, from: string, to: string, starts: string, ends: string) =>
      draft(i, { start_location: from, end_location: to, starts_at: starts, ends_at: ends })
    const drafts = [
      bare(0, 'Köln Hbf', 'Berlin', '2027-04-01T06:00:00Z', '2027-04-01T10:00:00Z'),
      bare(1, 'BERLIN ', 'koln  hbf', '2027-04-01T16:00:00Z', '2027-04-01T20:00:00Z'),
    ]
    expect(shape(drafts)).toEqual([['outbound:0', 'return:1']])
  })

  it('keeps legs less than 24 h apart together and splits at 24 h or more', () => {
    const first = leg(0, 'Hamburg', 'Paris', '2027-04-01T08:00:00Z', '2027-04-01T10:00:00Z')
    const next = (starts: string) => leg(1, 'Paris', 'Rome', starts, null)
    expect(shape([first, next('2027-04-02T09:59:00Z')])).toEqual([['-:0,1']])
    expect(shape([first, next('2027-04-02T10:00:00Z')])).toEqual([['-:0', '-:1']])
  })

  it('puts a leg without times last, on its own, with no durations', () => {
    const untimed = leg(0, 'Istanbul', 'Beijing', null, null)
    const model = buildImportModel([untimed, hamIst(1)])
    expect(model.tickets[0].journeys.map((j) => j.legs.map((l) => l.draft.index))).toEqual([[1], [0]])
    expect(model.tickets[0].journeys[1]).toMatchObject({ durationMinutes: null, startDate: null, endDate: null, dayOffset: 0 })
  })

  it('gives no duration or connection time when an arrival is missing', () => {
    const journey = buildImportModel([hamIst(0, { ends_at: null }), istPek(1)]).tickets[0].journeys[0]
    expect(journey.connections[0].minutes).toBeNull()
    expect(journey.legs[0].durationMinutes).toBeNull()
  })

  it('claims no return when places are missing', () => {
    const drafts = [
      leg(0, null, null, '2027-04-01T06:00:00Z', '2027-04-01T10:00:00Z'),
      leg(1, null, null, '2027-04-08T06:00:00Z', '2027-04-08T10:00:00Z'),
    ]
    const model = buildImportModel(drafts)
    expect(model.tickets[0].journeys.map((j) => j.direction)).toEqual([null, null])
    expect(model.tickets[0].journeys[0].from).toEqual({ id: null, name: null })
  })
})

describe('buildImportModel tickets', () => {
  const codes = (drafts: Draft[]) => buildImportModel(drafts).tickets.map((t) => [t.code, t.legs.map((l) => l.draft.index)])

  it('matches codes trimmed and case-insensitively and adds code-less legs to the only code', () => {
    expect(codes([hamIst(0, { confirmation_code: ' t7qk2m ' }), istPek(1), pekIst(2, { confirmation_code: null }), istHam(3, { confirmation_code: '  ' })])).toEqual([
      ['t7qk2m', [0, 1, 2, 3]],
    ])
  })

  it('groups legs without any code for display only', () => {
    const model = buildImportModel([hamIst(0, { confirmation_code: null, price_minor: 100, currency: 'EUR' }), istPek(1, { confirmation_code: null, price_minor: 100, currency: 'EUR' })])
    expect(model.tickets).toHaveLength(1)
    expect(model.tickets[0]).toMatchObject({ code: null, price: { kind: 'per_leg' } })
    expect(model.tickets[0].legs.map((l) => l.price)).toEqual([{ minor: 100, currency: 'EUR' }, { minor: 100, currency: 'EUR' }])
  })

  it('gives code-less legs without any price a price each, not one total', () => {
    const none = { confirmation_code: null, price_minor: null, currency: null }
    expect(buildImportModel([hamIst(0, none), istPek(1, none)]).tickets[0].price).toEqual({ kind: 'per_leg' })
  })

  it('keeps one code-less leg without a price as a ticket price', () => {
    expect(buildImportModel([hamIst(0, { confirmation_code: null, price_minor: null, currency: null })]).tickets[0].price).toEqual({ kind: 'none' })
  })

  it('keeps two codes apart and leaves a code-less leg in its own group', () => {
    const drafts = [hamIst(0), istPek(1, { confirmation_code: 'OTHER' }), pekIst(2, { confirmation_code: null })]
    expect(codes(drafts)).toEqual([['T7QK2M', [0]], ['OTHER', [1]], [null, [2]]])
  })

  it('lists a hotel next to the flights as a single booking', () => {
    const hotel = draft(2, { type: 'accommodation', confirmation_code: 'HOTEL1' })
    const model = buildImportModel([hamIst(0), istPek(1, { confirmation_code: null }), hotel])
    expect(model.singles).toEqual([hotel])
    expect(model.tickets).toHaveLength(1)
    expect(model.tickets[0].legs).toHaveLength(2)
  })

  it('leaves confirmed and dismissed drafts out but reports a confirmed leg', () => {
    const drafts = [hamIst(0, { confirmed_booking_id: 'b1' }), istPek(1), pekIst(2, { dismissed: true }), istHam(3, { confirmation_code: null }), draft(4, { type: 'activity', dismissed: true })]
    const model = buildImportModel(drafts)
    expect(model.singles).toEqual([])
    expect(model.tickets[0].alreadyConfirmed).toBe(true)
    expect(model.tickets[0].legs.map((l) => l.draft.index)).toEqual([1, 3])
    expect(buildImportModel(roundTrip()).tickets[0].alreadyConfirmed).toBe(false)
  })

  it('omits a ticket whose legs are all handled', () => {
    expect(buildImportModel([hamIst(0, { confirmed_booking_id: 'b1' })]).tickets).toEqual([])
  })
})

describe('buildImportModel price', () => {
  const eur = (minor: number) => ({ price_minor: minor, currency: 'EUR' })
  const price = (a: Partial<Draft>, b: Partial<Draft>) => buildImportModel([hamIst(0, a), istPek(1, b)]).tickets[0].price

  it('takes a single price as the ticket total', () => {
    expect(price(eur(118460), {})).toEqual({ kind: 'total', minor: 118460, currency: 'EUR' })
  })

  it('counts a repeated equal price once', () => {
    expect(price(eur(118460), eur(118460))).toEqual({ kind: 'total', minor: 118460, currency: 'EUR' })
  })

  it('keeps different prices on their legs', () => {
    const ticket = buildImportModel([hamIst(0, eur(100)), istPek(1, eur(200))]).tickets[0]
    expect(ticket.price).toEqual({ kind: 'per_leg' })
    expect(ticket.legs.map((l) => l.price?.minor)).toEqual([100, 200])
  })

  it('treats different currencies as per-leg prices', () => {
    expect(price(eur(100), { price_minor: 100, currency: 'CHF' })).toEqual({ kind: 'per_leg' })
  })

  it('reports no price when no leg has a complete one', () => {
    expect(price({ price_minor: 100 }, { currency: 'EUR' })).toEqual({ kind: 'none' })
  })

  it('stays per leg after a leg with another price was confirmed', () => {
    expect(price({ ...eur(100), confirmed_booking_id: 'b1' }, eur(200))).toEqual({ kind: 'per_leg' })
  })
})

describe('buildImportModel saved bookings', () => {
  const eur = (minor: number) => ({ price_minor: minor, currency: 'EUR' })
  const saved = (code: string | null, minor: number | null) => ({ b1: { confirmation_code: code, price_minor: minor, currency: minor === null ? null : 'EUR' } })
  const ticket = (s: Record<string, { confirmation_code: string | null; price_minor: number | null; currency: string | null }>) =>
    buildImportModel([hamIst(0, { ...eur(100), confirmed_booking_id: 'b1' }), istPek(1, eur(100))], s).tickets[0]

  it('reads the saved code and total back from the saved booking', () => {
    expect(ticket(saved('NEW1', 5000)).saved).toEqual({ code: 'NEW1', price: { minor: 5000, currency: 'EUR' } })
  })

  it('reads a cleared total and code back as none', () => {
    expect(ticket(saved(null, null)).saved).toEqual({ code: null, price: null })
  })

  it('knows nothing while the saved booking is not on the device', () => {
    expect(ticket({}).saved).toBeNull()
  })

  it('has no saved values without a confirmed leg', () => {
    expect(buildImportModel([hamIst(0), istPek(1)], saved('X', 1)).tickets[0].saved).toBeNull()
  })
})

describe('tripFit', () => {
  const trip = { start_date: '2027-04-02', end_date: '2027-04-17' }
  const fit = (starts: string | null, ends: string | null, t: { start_date: string | null; end_date: string | null } = trip) =>
    tripFit(buildImportModel([leg(0, 'Hamburg', 'Berlin', starts, ends)]).tickets[0].journeys[0], t)
  const at = (date: string) => `${date}T12:00:00Z`

  it('fits on the first and last day', () => {
    expect(fit(at('2027-04-02'), at('2027-04-17'))).toEqual({ code: 'fits' })
  })

  it('uses local calendar dates, not UTC ones', () => {
    // 23:30Z on Apr 1 is already Apr 2 in Hamburg
    expect(fit('2027-04-01T23:30:00Z', '2027-04-02T01:00:00Z')).toEqual({ code: 'fits' })
  })

  it('says how many days before the start a journey leaves', () => {
    expect(fit(at('2027-04-01'), at('2027-04-02'))).toEqual({ code: 'leaves_before_start', days: 1 })
  })

  it('says when a journey already lands before the start', () => {
    expect(fit(at('2027-03-30'), at('2027-03-31'))).toEqual({ code: 'lands_before_start', days: 2 })
  })

  it('says how many days after the end a journey lands or leaves', () => {
    expect(fit(at('2027-04-17'), at('2027-04-18'))).toEqual({ code: 'lands_after_end', days: 1 })
    expect(fit(at('2027-04-20'), at('2027-04-20'))).toEqual({ code: 'leaves_after_end', days: 3 })
  })

  it('calls more than 14 days away far outside', () => {
    expect(fit(at('2027-05-01'), at('2027-05-01'))).toEqual({ code: 'leaves_after_end', days: 14 })
    expect(fit(at('2027-05-02'), at('2027-05-02'))).toEqual({ code: 'far_outside' })
    expect(fit(at('2027-03-19'), at('2027-03-19'))).toEqual({ code: 'lands_before_start', days: 14 })
    expect(fit(at('2027-03-18'), at('2027-03-18'))).toEqual({ code: 'far_outside' })
  })

  it('judges by the one time a journey has', () => {
    expect(fit(at('2027-04-20'), null)).toEqual({ code: 'leaves_after_end', days: 3 })
    expect(fit(null, at('2027-03-31'))).toEqual({ code: 'lands_before_start', days: 2 })
  })

  it('states nothing without trip dates or journey times', () => {
    expect(fit(at('2027-04-05'), at('2027-04-05'), { start_date: null, end_date: null })).toBeNull()
    expect(fit(null, null)).toBeNull()
  })
})

describe('buildImportModel with printed times whose zone is unknown', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  /**
   * Hamburg 06:55 to Istanbul, on to Beijing, with no airport found in Istanbul: the printed 11:30 arrival is read in
   * Berlin (the departure's zone) and the printed 13:00 departure in the device zone, so the instants are out of order.
   */
  const viaUnknown = () => {
    vi.stubEnv('TZ', 'Asia/Tokyo')
    return [
      leg(0, 'Hamburg', null, '2027-04-02T04:55:00Z', '2027-04-02T09:30:00Z', { end_location: 'Istanbul', timezone: 'Europe/Berlin', unzoned: { start: false, end: true } }),
      leg(1, null, 'Beijing', '2027-04-02T04:00:00Z', '2027-04-02T19:00:00Z', { start_location: 'Istanbul', timezone: 'Asia/Tokyo', unzoned: { start: true, end: false } }),
    ]
  }

  it('orders and joins the legs by the printed clock and takes the connection from it', () => {
    const drafts = viaUnknown()
    expect(shape(drafts)).toEqual([['-:0,1']])
    expect(buildImportModel(drafts).tickets[0].journeys[0].connections).toEqual([{ minutes: 90, at: { id: null, name: 'Istanbul' } }])
  })

  it('gives no duration from a time whose zone is unknown, but keeps the dates', () => {
    const [journey] = buildImportModel(viaUnknown()).tickets[0].journeys
    expect(journey.legs.map((l) => l.durationMinutes)).toEqual([null, null])
    expect(journey).toMatchObject({ startDate: '2027-04-02', endDate: '2027-04-03', dayOffset: 1 })
  })

  it('gives no journey total when its first departure has an unknown zone', () => {
    const d = leg(0, 'Hamburg', 'Istanbul', '2027-04-02T04:55:00Z', '2027-04-02T09:30:00Z', { unzoned: { start: true, end: false } })
    expect(buildImportModel([d]).tickets[0].journeys[0].durationMinutes).toBeNull()
  })
})
