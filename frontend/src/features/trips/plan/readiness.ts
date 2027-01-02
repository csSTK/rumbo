import { coversNight, type TransportRole, type TransportRow } from '../../bookings/transport'
import type { Day, PlaceBrief, Stay } from '../api'
import { gapDefaults, type TransportDefaults } from '../day/transportDefaults'

export interface ReadinessInput {
  /** All days of the trip. */
  days: Day[]
  stays: Stay[]
  /** Transport rows per day id (see useTransportByDay). */
  transport: ReadonlyMap<string, TransportRow[]>
  origin: PlaceBrief | null
  startDate: string | null
}

export interface Readiness {
  hasStays: boolean
  /** Nights of the trip (every day but the last; the same days `no_overnight` checks). */
  nights: number
  nightsCovered: number
  nightsOpen: number
  /** Gaps between consecutive stays plus to and from the origin. */
  transfers: number
  transfersCovered: number
  transfersOpen: number
  /** Days without stops; they never count against the percentage. */
  emptyDays: number
  /** The days without stops, in trip order (day ids). */
  emptyDayIds: string[]
  /** Night days without a place to sleep, per stay in trip order (stays without an open night are left out) and outside any stay. They sum to `nightsOpen`. */
  openNights: { stay: Stay; days: Day[] }[]
  openNightsOutsideStays: Day[]
  /** (covered nights + covered transfers) / (nights + transfers); null without stays. */
  percent: number | null
  /** The first night without a place to sleep, extended over the following uncovered nights of its stay (day ids). */
  firstUncoveredNight: { first: string; last: string } | null
  /** The first transfer without transport: the stay it leads to (null = back to the origin) and the Add transport defaults. */
  firstOpenGap: { next: Stay | null; defaults: TransportDefaults } | null
}

const firstPos = (s: Stay) => Math.min(...s.days.map((d) => d.position))
const lastPos = (s: Stay) => Math.max(...s.days.map((d) => d.position))

/** Whether the night after a day has a place to sleep (lodging, overnight stop, sleep stop or overnight transport). */
export const isNightCovered = (d: Day, rows: TransportRow[]) =>
  d.lodging_id != null || d.overnight_stop_id != null || d.stops.some((s) => s.kind === 'sleep') || coversNight(rows)

/**
 * The day positions a transfer sits between: the last day of the stay before `next` (null: the trip origin
 * side) and the first day of `next` (null: back to the origin, no later boundary). `next` is a stay of
 * `stays` with days, or null for the way back after the last stay.
 */
export function gapBounds(stays: Stay[], next: Stay | null): { from: number | null; to: number | null } {
  const placed = stays.filter((s) => s.days.length > 0).sort((a, b) => firstPos(a) - firstPos(b))
  const i = next ? placed.findIndex((s) => s.id === next.id) : placed.length
  const prev = i > 0 ? placed[i - 1] : undefined
  return { from: prev ? lastPos(prev) : null, to: next ? firstPos(next) : null }
}

/**
 * The transport rows that cover a gap, with their day, in trip order: a departure on the earlier boundary
 * day, an arrival on the later, anything between. `days` are all days of the trip.
 */
export function gapRows(days: Day[], transport: ReadonlyMap<string, TransportRow[]>, from: number | null, to: number | null): { day: Day; row: TransportRow }[] {
  const out: { day: Day; row: TransportRow }[] = []
  for (const day of [...days].sort((a, b) => a.position - b.position)) {
    if ((from !== null && day.position < from) || (to !== null && day.position > to)) continue
    const allowed: TransportRole[] = day.position === from ? ['departs', 'overnight'] : day.position === to ? ['arrives', 'overnight'] : ['departs', 'arrives', 'overnight']
    for (const row of transport.get(day.id) ?? []) if (allowed.includes(row.role)) out.push({ day, row })
  }
  return out
}

/**
 * The transport rows that count as the transfer before `next` (null: the way back after the last stay), in trip order. Between
 * two stays that is every row of `gapRows`. The origin gaps are strict: the way out needs an arrival on the first stay's first
 * day or at its place, the way back a departure on the last stay's last day or from its place; other transport on travel days
 * (a day-trip ferry) does not count. Readiness and the itinerary's transfer bar read the gap through this (Today's transfer only handles gaps between two stays and keeps `gapRows`).
 */
export function transferRows(days: Day[], transport: ReadonlyMap<string, TransportRow[]>, stays: Stay[], next: Stay | null): { day: Day; row: TransportRow }[] {
  const { from, to } = gapBounds(stays, next)
  if (next && from === null && to !== null) {
    // An overnight flight can land on a later day of the first stay: an arrival at its place within the stay's days counts too.
    return gapRows(days, transport, null, lastPos(next)).filter(({ day, row }) => row.role === 'arrives' && (day.position === to || row.booking.end_place_id === next.place_id))
  }
  const rows = gapRows(days, transport, from, to)
  if (from !== null && to !== null) return rows
  const last = stays.filter((s) => s.days.length > 0).sort((a, b) => firstPos(a) - firstPos(b)).pop()
  if (!last || from === null) return []
  return rows.filter(({ day, row }) => row.role === 'departs' && (day.position === from || row.booking.start_place_id === last.place_id))
}

/** The nights of a trip: every day but the last, which is the departure day (one definition for readiness and Quick setup). */
export function nightDays(days: Day[]): Day[] {
  return [...days].sort((a, b) => a.position - b.position).slice(0, -1)
}

/**
 * How ready the itinerary is, from the local store only: nights with a place to sleep (lodging, overnight
 * stop, sleep stop or overnight transport, as the no_overnight warning counts) and transfers with a
 * transport booking. Days without stops do not count.
 */
export function computeReadiness({ days, stays, transport, origin, startDate }: ReadinessInput): Readiness {
  const placed = stays.filter((s) => s.days.length > 0).sort((a, b) => firstPos(a) - firstPos(b))
  const ordered = [...days].sort((a, b) => a.position - b.position)
  const rowsOf = (d: Day) => transport.get(d.id) ?? []

  const covered = (d: Day) => isNightCovered(d, rowsOf(d))
  const nights = nightDays(ordered)
  const open = nights.filter((d) => !covered(d))

  let firstUncoveredNight: Readiness['firstUncoveredNight'] = null
  if (open.length > 0) {
    const stayOf = (d: Day) => placed.find((s) => s.days.some((x) => x.id === d.id))?.id ?? null
    const first = open[0]
    let last = first
    for (const d of open.slice(1)) {
      if (d.position === last.position + 1 && stayOf(d) === stayOf(first)) last = d
      else break
    }
    firstUncoveredNight = { first: first.id, last: last.id }
  }

  // A gap sits between two boundaries (or a boundary and the origin); `transferRows` says which transport covers it.
  const gaps: { next: Stay | null; from: number | null; to: number | null }[] = []
  if (placed.length > 0) {
    if (origin) gaps.push({ next: placed[0], ...gapBounds(stays, placed[0]) })
    for (let i = 1; i < placed.length; i++) gaps.push({ next: placed[i], ...gapBounds(stays, placed[i]) })
    if (origin) gaps.push({ next: null, ...gapBounds(stays, null) })
  }
  const gapCovered = (g: { next: Stay | null; from: number | null; to: number | null }) => transferRows(ordered, transport, stays, g.next).length > 0
  const openGaps = gaps.filter((g) => !gapCovered(g))
  const firstGap = openGaps[0]

  const stayIdOf = new Map(placed.flatMap((s) => s.days.map((d) => [d.id, s.id] as const)))
  const openNights = placed
    .map((stay) => ({ stay, days: open.filter((d) => stayIdOf.get(d.id) === stay.id) }))
    .filter((e) => e.days.length > 0)

  const emptyDays = ordered.filter((d) => d.stops.length === 0)
  const hasStays = placed.length > 0
  const total = nights.length + gaps.length
  const done = nights.length - open.length + (gaps.length - openGaps.length)
  return {
    hasStays,
    nights: nights.length,
    nightsCovered: nights.length - open.length,
    nightsOpen: open.length,
    transfers: gaps.length,
    transfersCovered: gaps.length - openGaps.length,
    transfersOpen: openGaps.length,
    emptyDays: emptyDays.length,
    emptyDayIds: emptyDays.map((d) => d.id),
    openNights,
    openNightsOutsideStays: open.filter((d) => !stayIdOf.has(d.id)),
    percent: hasStays ? (total === 0 ? 100 : Math.round((done / total) * 100)) : null,
    firstUncoveredNight,
    firstOpenGap: firstGap ? { next: firstGap.next, defaults: gapDefaults(stays, firstGap.next, origin, startDate) } : null,
  }
}
