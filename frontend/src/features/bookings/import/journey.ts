/**
 * Pure model of the import review: the drafts of one email or file, grouped into tickets with
 * journeys (Outbound and Return) and legs, plus the single bookings. Codes and numbers only, no texts.
 */
import { calendarDate, daysBetween, knownZone } from '../../../shared/dates/calendar'
import type { Trip } from '../../trips/api'
import { deviceZone, isoToZonedLocal } from '../dates'
import { isTransport } from '../transport'
import type { Draft } from './api'

export type DraftInput = Pick<
  Draft,
  | 'index' | 'type' | 'confirmation_code' | 'starts_at' | 'ends_at' | 'start_location' | 'end_location'
  | 'start_place_id' | 'end_place_id' | 'price_minor' | 'currency' | 'confirmed_booking_id' | 'dismissed'
  | 'timezone' | 'start_place' | 'end_place'
> & {
  /**
   * Ends whose zone is not known (a printed time without one): their instant is read in a borrowed zone, so only their
   * local clock holds.
   */
  unzoned?: { start: boolean; end: boolean }
}

export interface Endpoint {
  id: string | null
  /** The draft's location text, else the resolved place's name. */
  name: string | null
}

export interface Money {
  minor: number
  currency: string
}

/** `total`: one price for the whole ticket, saved once. `per_leg`: each leg keeps its own `price`. */
export type TicketPrice = ({ kind: 'total' } & Money) | { kind: 'per_leg' } | { kind: 'none' }

/** Times of a leg or a journey. */
export interface Span {
  startsAt: string | null
  endsAt: string | null
  /** IANA zones of the two ends; null = the device zone. */
  startZone: string | null
  endZone: string | null
  /** Local calendar dates (YYYY-MM-DD) in those zones. */
  startDate: string | null
  endDate: string | null
  /** From the instants; null without both, when a zone is unknown or when the end is before the start. */
  durationMinutes: number | null
  /** Local calendar days from the start date to the end date (+1 arrivals); 0 without both. */
  dayOffset: number
}

export interface Leg<D extends DraftInput = Draft> extends Span {
  draft: D
  from: Endpoint
  to: Endpoint
  /** The draft's own price; only shown and sent per leg when the ticket is `per_leg`. */
  price: Money | null
}

export interface Connection {
  minutes: number | null
  /** Where the previous leg arrives. */
  at: Endpoint
}

export interface Journey<D extends DraftInput = Draft> extends Span {
  direction: 'outbound' | 'return' | null
  from: Endpoint
  to: Endpoint
  legs: Leg<D>[]
  /** One between each two consecutive legs. */
  connections: Connection[]
  changes: number
}

/** What a saved booking of this import carries (the part the import review reads back). */
export interface SavedBooking {
  confirmation_code: string | null
  price_minor: number | null
  currency: string | null
}

export interface Ticket<D extends DraftInput = Draft> {
  /** The confirmation code as first written (trimmed); null for the legs without a shared code. */
  code: string | null
  /** A leg of this ticket is already a booking: later adds send no ticket total. */
  alreadyConfirmed: boolean
  price: TicketPrice
  /**
   * The code and total the ticket's already saved bookings carry, which may be edited ones; null while none is known
   * (nothing saved, or not on this device yet). Later legs are saved with this code.
   */
  saved: { code: string | null; price: Money | null } | null
  journeys: Journey<D>[]
  /** The open legs in departure order. */
  legs: Leg<D>[]
}

export interface ImportModel<D extends DraftInput = Draft> {
  tickets: Ticket<D>[]
  /** Open drafts that are no transport, in draft order. */
  singles: D[]
}

export type TripFit =
  | { code: 'fits' }
  | { code: 'leaves_before_start' | 'lands_before_start' | 'leaves_after_end' | 'lands_after_end'; days: number }
  | { code: 'far_outside' }

const DAY_MINUTES = 24 * 60
const FAR_DAYS = 14

const isOpen = (d: DraftInput) => !d.confirmed_booking_id && !d.dismissed
const codeKey = (d: DraftInput) => d.confirmation_code?.trim().toLowerCase() ?? ''
const instant = (iso: string | null) => (iso && !Number.isNaN(Date.parse(iso)) ? iso : null)
/** One end of a leg in time; `unzoned` as in `DraftInput`. */
interface Moment {
  iso: string
  zone: string | null
  unzoned: boolean
}

const moment = (iso: string | null, zone: string | null, unzoned = false): Moment | null => (iso ? { iso, zone, unzoned } : null)
const departureOf = (l: Leg<DraftInput>) => moment(l.startsAt, l.startZone, l.draft.unzoned?.start)
const arrivalOf = (l: Leg<DraftInput>) => moment(l.endsAt, l.endZone, l.draft.unzoned?.end)

/** The local clock of a moment, as if it were UTC. */
const clock = (m: Moment) => Date.parse(`${isoToZonedLocal(m.iso, m.zone ?? deviceZone() ?? 'UTC')}Z`)

/** By the instants; by the local clocks when a zone is unknown (a wait is at one place, so both clocks are its own). */
function millisBetween(from: Moment, to: Moment): number {
  return from.unzoned || to.unzoned ? clock(to) - clock(from) : Date.parse(to.iso) - Date.parse(from.iso)
}

const minutesBetween = (from: Moment, to: Moment) => Math.round(millisBetween(from, to) / 60_000)
const priceOf = (d: Pick<DraftInput, 'price_minor' | 'currency'>): Money | null =>
  d.price_minor != null && d.currency ? { minor: d.price_minor, currency: d.currency } : null

function span(
  startsAt: string | null,
  endsAt: string | null,
  startZone: string | null,
  endZone: string | null,
  unzoned: boolean,
): Span {
  const startDate = startsAt ? calendarDate(startsAt, startZone) : null
  const endDate = endsAt ? calendarDate(endsAt, endZone) : null
  // two different places: without both zones the time between them is not known
  const minutes = startsAt && endsAt && !unzoned ? (Date.parse(endsAt) - Date.parse(startsAt)) / 60_000 : null
  return {
    startsAt,
    endsAt,
    startZone,
    endZone,
    startDate,
    endDate,
    durationMinutes: minutes !== null && minutes >= 0 ? Math.round(minutes) : null,
    dayOffset: startDate && endDate ? daysBetween(startDate, endDate) : 0,
  }
}

export function legOf<D extends DraftInput>(draft: D): Leg<D> {
  const startZone = knownZone(draft.start_place?.timezone) ?? knownZone(draft.timezone)
  const endZone = knownZone(draft.end_place?.timezone) ?? startZone
  return {
    draft,
    from: { id: draft.start_place_id, name: draft.start_location?.trim() || draft.start_place?.name || null },
    to: { id: draft.end_place_id, name: draft.end_location?.trim() || draft.end_place?.name || null },
    price: priceOf(draft),
    ...span(instant(draft.starts_at), instant(draft.ends_at), startZone, endZone, !!(draft.unzoned?.start || draft.unzoned?.end)),
  }
}

/** By departure instant (else arrival), as `millisBetween`; legs without any time last, in draft order. */
export function byDeparture(a: Leg<DraftInput>, b: Leg<DraftInput>): number {
  const from = departureOf(a) ?? arrivalOf(a)
  const to = departureOf(b) ?? arrivalOf(b)
  const order = from && to ? millisBetween(to, from) : Number(!from) - Number(!to)
  return order || a.draft.index - b.draft.index
}

const normalise = (text: string | null) =>
  (text ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()

function samePlace(a: Endpoint, b: Endpoint): boolean {
  if (a.id && a.id === b.id) return true
  const name = normalise(a.name)
  return !!name && name === normalise(b.name)
}

/** Minutes from the previous arrival (else departure) to the next departure; null when unknown. */
function gap(previous: Leg<DraftInput>, next: Leg<DraftInput>): number | null {
  const from = arrivalOf(previous) ?? departureOf(previous)
  const to = departureOf(next) ?? arrivalOf(next)
  return from && to ? minutesBetween(from, to) : null
}

/** A chain that ends where it started is a same-day return: split it at its longest gap. */
function splitReturn<D extends DraftInput>(chain: Leg<D>[]): Leg<D>[][] {
  if (chain.length < 2 || !samePlace(chain[chain.length - 1].to, chain[0].from)) return [chain]
  // inside a chain every gap is known
  const gaps = chain.slice(1).map((leg, i) => gap(chain[i], leg) as number)
  const cut = gaps.indexOf(Math.max(...gaps)) + 1
  return [...splitReturn(chain.slice(0, cut)), ...splitReturn(chain.slice(cut))]
}

function chainsOf<D extends DraftInput>(legs: Leg<D>[]): Leg<D>[][] {
  const chains: Leg<D>[][] = []
  for (const leg of legs) {
    const chain = chains[chains.length - 1]
    const wait = chain ? gap(chain[chain.length - 1], leg) : null
    if (chain && wait !== null && wait < DAY_MINUTES) chain.push(leg)
    else chains.push([leg])
  }
  return chains.flatMap(splitReturn)
}

export function journeyOf<D extends DraftInput>(legs: Leg<D>[]): Journey<D> {
  const first = legs[0]
  const last = legs[legs.length - 1]
  return {
    direction: null,
    from: first.from,
    to: last.to,
    legs,
    connections: legs.slice(1).map((next, i) => {
      const previous = legs[i]
      const arrived = arrivalOf(previous)
      const leaves = departureOf(next)
      const minutes = arrived && leaves ? minutesBetween(arrived, leaves) : null
      return { minutes: minutes !== null && minutes >= 0 ? minutes : null, at: previous.to }
    }),
    changes: legs.length - 1,
    ...span(first.startsAt, last.endsAt, first.startZone, last.endZone, !!(first.draft.unzoned?.start || last.draft.unzoned?.end)),
  }
}

function journeysOf<D extends DraftInput>(legs: Leg<D>[]): Journey<D>[] {
  const journeys = chainsOf(legs).map(journeyOf)
  if (journeys.length === 2) {
    const [out, back] = journeys
    if (samePlace(back.from, out.to) && samePlace(back.to, out.from)) {
      out.direction = 'outbound'
      back.direction = 'return'
    }
  }
  return journeys
}

/** Judged over all of the ticket's drafts, so it does not change while legs are added. */
function ticketPrice(drafts: DraftInput[], shared: boolean): TicketPrice {
  const prices = drafts.map(priceOf).filter((p): p is Money => !!p)
  // legs without a shared code never share a price, so each can get its own
  if (!prices.length) return shared || drafts.length < 2 ? { kind: 'none' } : { kind: 'per_leg' }
  const [first] = prices
  const equal = prices.every((p) => p.minor === first.minor && p.currency === first.currency)
  return shared && equal ? { kind: 'total', ...first } : { kind: 'per_leg' }
}

/** The saved bookings of a ticket's confirmed drafts, read back; the first code and the first total win. */
function savedOf(all: DraftInput[], saved: Record<string, SavedBooking>): Ticket['saved'] {
  const rows = all.flatMap((d) => (d.confirmed_booking_id && saved[d.confirmed_booking_id] ? [saved[d.confirmed_booking_id]] : []))
  if (!rows.length) return null
  const priced = rows.find((r) => priceOf(r))
  return { code: rows.map((r) => r.confirmation_code?.trim()).find(Boolean) ?? null, price: priced ? priceOf(priced) : null }
}

/** `saved`: the bookings already saved from these drafts, by booking id. */
export function buildImportModel<D extends DraftInput>(drafts: D[], saved: Record<string, SavedBooking> = {}): ImportModel<D> {
  const transport = drafts.filter(isTransport)
  const codes = [...new Set(transport.map(codeKey).filter(Boolean))]
  const onlyCode = codes.length === 1 ? codes[0] : ''
  const groups = new Map<string, D[]>()
  for (const d of transport) {
    const key = codeKey(d) || onlyCode
    groups.set(key, [...(groups.get(key) ?? []), d])
  }
  const tickets = [...groups].flatMap(([key, all]): Ticket<D>[] => {
    const legs = all.filter(isOpen).map(legOf).sort(byDeparture)
    if (!legs.length) return []
    const written = all.find((d) => codeKey(d) === key)?.confirmation_code?.trim()
    return [
      {
        code: key ? (written ?? null) : null,
        alreadyConfirmed: all.some((d) => !!d.confirmed_booking_id),
        price: ticketPrice(all, !!key),
        saved: savedOf(all, saved),
        journeys: journeysOf(legs),
        legs,
      },
    ]
  })
  tickets.sort((a, b) => byDeparture(a.legs[0], b.legs[0]))
  return { tickets, singles: drafts.filter((d) => !isTransport(d) && isOpen(d)) }
}

/** How a journey sits in the trip's dates (local calendar dates); null when either has none. */
export function tripFit(
  journey: Pick<Span, 'startDate' | 'endDate'>,
  trip: Pick<Trip, 'start_date' | 'end_date'>,
): TripFit | null {
  const leaves = journey.startDate ?? journey.endDate
  const lands = journey.endDate ?? journey.startDate
  if (!leaves || !lands || !trip.start_date || !trip.end_date) return null
  const leavesAfterEnd = daysBetween(trip.end_date, leaves)
  const landsBeforeStart = daysBetween(lands, trip.start_date)
  if (leavesAfterEnd > FAR_DAYS || landsBeforeStart > FAR_DAYS) return { code: 'far_outside' }
  if (leavesAfterEnd > 0) return { code: 'leaves_after_end', days: leavesAfterEnd }
  if (landsBeforeStart > 0) return { code: 'lands_before_start', days: landsBeforeStart }
  const leavesBeforeStart = daysBetween(leaves, trip.start_date)
  if (leavesBeforeStart > 0) return { code: 'leaves_before_start', days: leavesBeforeStart }
  const landsAfterEnd = daysBetween(trip.end_date, lands)
  if (landsAfterEnd > 0) return { code: 'lands_after_end', days: landsAfterEnd }
  return { code: 'fits' }
}
