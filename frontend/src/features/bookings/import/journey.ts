/**
 * Pure model of the import review: the drafts of one email or file, grouped into tickets with
 * journeys (Outbound and Return) and legs, plus the single bookings. Codes and numbers only, no texts.
 */
import { calendarDate, daysBetween, knownZone } from '../../../shared/dates/calendar'
import type { Trip } from '../../trips/api'
import { isTransport } from '../transport'
import type { Draft } from './api'

export type DraftInput = Pick<
  Draft,
  | 'index' | 'type' | 'confirmation_code' | 'starts_at' | 'ends_at' | 'start_location' | 'end_location'
  | 'start_place_id' | 'end_place_id' | 'price_minor' | 'currency' | 'confirmed_booking_id' | 'dismissed'
  | 'timezone' | 'start_place' | 'end_place'
>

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
  /** From the instants; null without both or when the end is before the start. */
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

export interface Ticket<D extends DraftInput = Draft> {
  /** The confirmation code as first written (trimmed); null for the legs without a shared code. */
  code: string | null
  /** A leg of this ticket is already a booking: later adds send no ticket total. */
  alreadyConfirmed: boolean
  price: TicketPrice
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
const minutesBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 60_000)
const priceOf = (d: DraftInput): Money | null =>
  d.price_minor != null && d.currency ? { minor: d.price_minor, currency: d.currency } : null

function span(startsAt: string | null, endsAt: string | null, startZone: string | null, endZone: string | null): Span {
  const startDate = startsAt ? calendarDate(startsAt, startZone) : null
  const endDate = endsAt ? calendarDate(endsAt, endZone) : null
  const minutes = startsAt && endsAt ? minutesBetween(startsAt, endsAt) : null
  return {
    startsAt,
    endsAt,
    startZone,
    endZone,
    startDate,
    endDate,
    durationMinutes: minutes !== null && minutes >= 0 ? minutes : null,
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
    ...span(instant(draft.starts_at), instant(draft.ends_at), startZone, endZone),
  }
}

/** By departure instant (else arrival); legs without any time last, in draft order. */
export function byDeparture(a: Leg<DraftInput>, b: Leg<DraftInput>): number {
  const at = (l: Leg<DraftInput>) => {
    const iso = l.startsAt ?? l.endsAt
    return iso ? Date.parse(iso) : Number.MAX_SAFE_INTEGER
  }
  return at(a) - at(b) || a.draft.index - b.draft.index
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
  const from = previous.endsAt ?? previous.startsAt
  const to = next.startsAt ?? next.endsAt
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
      const minutes = previous.endsAt && next.startsAt ? minutesBetween(previous.endsAt, next.startsAt) : null
      return { minutes: minutes !== null && minutes >= 0 ? minutes : null, at: previous.to }
    }),
    changes: legs.length - 1,
    ...span(first.startsAt, last.endsAt, first.startZone, last.endZone),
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
  if (!prices.length) return { kind: 'none' }
  const [first] = prices
  const equal = prices.every((p) => p.minor === first.minor && p.currency === first.currency)
  return shared && equal ? { kind: 'total', ...first } : { kind: 'per_leg' }
}

export function buildImportModel<D extends DraftInput>(drafts: D[]): ImportModel<D> {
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
