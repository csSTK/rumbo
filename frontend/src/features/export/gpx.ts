import { i18n } from '../../shared/i18n'
import type { Day, Leg, Lodging, OriginLeg, Stop, Trip } from '../trips/api'

export interface GpxOptions {
  /** Export only this day's stops and the legs between them. */
  dayId?: string
  /** Lodgings as waypoints (type 'lodging'); a day export keeps only the lodgings that sleep on that day. */
  lodgings?: Lodging[]
  /** Legs between the trip origin and its first/last stop; exported as tracks when the trip has an origin. */
  originLegs?: OriginLeg[]
  /** Timestamp for metadata (defaults to now); injectable for tests. */
  now?: Date
}

function esc(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/** Strip characters XML 1.0 forbids (user text may contain control characters). */
function clean(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
}

const text = (s: string) => esc(clean(s))

function stopName(stop: Stop): string {
  return stop.place.name.trim() ? stop.place.name : i18n.t('export:gpx.stopFallback')
}

/**
 * GPX 1.1 for a trip: one wpt per stop (day, then stop order) and one trk per leg that has
 * geometry (legs only between exported stops). Pure; works from the local store's data.
 */
export function buildGpx(trip: Trip, days: Day[], legs: Leg[], opts: GpxOptions = {}): string {
  const chosen = days
    .filter((d) => !opts.dayId || d.id === opts.dayId)
    .sort((a, b) => a.position - b.position)
  const stops = chosen.flatMap((d) => [...d.stops].sort((a, b) => a.position - b.position))
  const byId = new Map(stops.map((s) => [s.id, s]))
  const title = trip.title.trim() ? trip.title : i18n.t('export:gpx.tripFallback')

  const out: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="Rumbo" xmlns="http://www.topografix.com/GPX/1/1">',
    `  <metadata><name>${text(title)}</name><time>${(opts.now ?? new Date()).toISOString()}</time></metadata>`,
  ]

  // Origin legs of this export (a day export keeps only those of the day's stops). The home
  // waypoint is always written for the whole trip, and for a day only when it has an origin leg.
  const origin = trip.origin ?? null
  const originLegs = origin
    ? (opts.originLegs ?? []).filter((l) => byId.has(l.stop_id) && l.geometry && l.geometry.length > 0)
    : []
  const home = origin?.name.trim() ? origin.name : i18n.t('export:gpx.originFallback')
  if (origin && (!opts.dayId || originLegs.length > 0)) {
    out.push(`  <wpt lat="${origin.latitude}" lon="${origin.longitude}">`)
    out.push(`    <name>${text(home)}</name>`)
    out.push('    <type>home</type>', '  </wpt>')
  }

  for (const s of stops) {
    out.push(`  <wpt lat="${s.place.latitude}" lon="${s.place.longitude}">`)
    out.push(`    <name>${text(stopName(s))}</name>`)
    if (s.notes) out.push(`    <desc>${text(s.notes)}</desc>`)
    out.push('  </wpt>')
  }

  const lodgings = (opts.lodgings ?? []).filter((l) => !opts.dayId || l.days.some((d) => d.id === opts.dayId))
  for (const l of lodgings) {
    const name = l.place.name.trim() ? l.place.name : i18n.t('export:gpx.lodgingFallback')
    out.push(`  <wpt lat="${l.place.latitude}" lon="${l.place.longitude}">`)
    out.push(`    <name>${text(name)}</name>`)
    if (l.notes) out.push(`    <desc>${text(l.notes)}</desc>`)
    out.push('    <type>lodging</type>', '  </wpt>')
  }

  for (const l of legs) {
    const from = byId.get(l.from_stop_id)
    const to = byId.get(l.to_stop_id)
    if (!from || !to || !l.geometry || l.geometry.length === 0) continue
    out.push('  <trk>')
    out.push(`    <name>${text(`${stopName(from)} → ${stopName(to)}`)}</name>`)
    out.push('    <trkseg>')
    for (const [lon, lat] of l.geometry) out.push(`      <trkpt lat="${lat}" lon="${lon}"/>`)
    out.push('    </trkseg>')
    out.push('  </trk>')
  }

  for (const l of originLegs) {
    const stopLabel = stopName(byId.get(l.stop_id) as Stop)
    out.push('  <trk>')
    out.push(`    <name>${text(l.origin_end === 'start' ? `${home} → ${stopLabel}` : `${stopLabel} → ${home}`)}</name>`)
    out.push('    <trkseg>')
    for (const [lon, lat] of l.geometry ?? []) out.push(`      <trkpt lat="${lat}" lon="${lon}"/>`)
    out.push('    </trkseg>')
    out.push('  </trk>')
  }

  out.push('</gpx>', '')
  return out.join('\n')
}
