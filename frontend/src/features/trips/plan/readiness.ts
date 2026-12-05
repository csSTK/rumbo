import type { TransportRole, TransportRow } from '../../bookings/transport'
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
  d.lodging_id != null || d.overnight_stop_id != null || d.stops.some((s) => s.kind === 'sleep') || rows.some((r) => r.role === 'overnight')

/**
 * How ready the itinerary is, from the local store only: nights with a place to sleep (lodging, overnight
 * stop, sleep stop or overnight transport, as the no_overnight warning counts) and transfers with a
 * transport booking. Days without stops do not count.
 */
export function computeReadiness({ days, stays, transport, origin, startDate }: ReadinessInput): Readiness {
  const placed = stays.filter((s) => s.days.length > 0).sort((a, b) => firstPos(a) - firstPos(b))
  const ordered = [...days].sort((a, b) => a.position - b.position)
  const lastPosition = ordered.length > 0 ? ordered[ordered.length - 1].position : -1
  const rowsOf = (d: Day) => transport.get(d.id) ?? []

  const covered = (d: Day) => isNightCovered(d, rowsOf(d))
  const nightDays = ordered.filter((d) => d.position !== lastPosition)
  const open = nightDays.filter((d) => !covered(d))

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

  // A gap is covered when transport touches its days: a departure on the earlier boundary day, an arrival on the later.
  const gapCovered = (from: number | null, to: number | null) =>
    ordered.some((d) => {
      if ((from !== null && d.position < from) || (to !== null && d.position > to)) return false
      return rowsOf(d).some((r) => {
        const allowed: TransportRole[] = d.position === from ? ['departs', 'overnight'] : d.position === to ? ['arrives', 'overnight'] : ['departs', 'arrives', 'overnight']
        return allowed.includes(r.role)
      })
    })

  const gaps: { next: Stay | null; from: number | null; to: number | null }[] = []
  if (placed.length > 0) {
    if (origin) gaps.push({ next: placed[0], from: null, to: firstPos(placed[0]) })
    for (let i = 1; i < placed.length; i++) gaps.push({ next: placed[i], from: lastPos(placed[i - 1]), to: firstPos(placed[i]) })
    if (origin) gaps.push({ next: null, from: lastPos(placed[placed.length - 1]), to: null })
  }
  const openGaps = gaps.filter((g) => !gapCovered(g.from, g.to))
  const firstGap = openGaps[0]

  const hasStays = placed.length > 0
  const total = nightDays.length + gaps.length
  const done = nightDays.length - open.length + (gaps.length - openGaps.length)
  return {
    hasStays,
    nights: nightDays.length,
    nightsCovered: nightDays.length - open.length,
    nightsOpen: open.length,
    transfers: gaps.length,
    transfersCovered: gaps.length - openGaps.length,
    transfersOpen: openGaps.length,
    emptyDays: ordered.filter((d) => d.stops.length === 0).length,
    percent: hasStays ? (total === 0 ? 100 : Math.round((done / total) * 100)) : null,
    firstUncoveredNight,
    firstOpenGap: firstGap ? { next: firstGap.next, defaults: gapDefaults(stays, firstGap.next, origin, startDate) } : null,
  }
}
