import { tripDate } from '../../shared/dates/calendar'
import type { Day, Leg } from '../trips/api'
import type { JournalTrack } from './api'
import type { SnapshotInput } from './routeSnapshot'

/** The calendar date of the day at `position` (0-based) from the trip start, as YYYY-MM-DD. */
export function dayDate(startDate: string | null, index: number): string | null {
  if (!startDate) return null
  if (!Number.isFinite(Date.parse(`${startDate}T00:00:00Z`))) return null
  return tripDate(startDate, index)
}

const stopsOf = (day: Day) => [...day.stops].sort((a, b) => a.position - b.position)

/** The day's stop dots, in stop order. */
export function dayPoints(day: Day): [number, number][] {
  return stopsOf(day).map((s) => [s.place.longitude, s.place.latitude])
}

/**
 * What the day's map draws: the imported track when there is one (what was actually driven or
 * walked), else the planned legs between the day's stops (their geometry, or a straight dashed
 * estimate where a leg has none). Null when there is no line.
 */
export function dayLines(day: Day, legs: Leg[], track: JournalTrack | null): SnapshotInput['lines'] {
  if (track && track.geometry.coordinates.length >= 2) return [{ coordinates: track.geometry.coordinates, computed: true }]
  const stops = stopsOf(day)
  const at = new Map(stops.map((s) => [s.id, [s.place.longitude, s.place.latitude] as [number, number]]))
  const lines: SnapshotInput['lines'] = []
  for (const leg of legs) {
    const from = at.get(leg.from_stop_id)
    const to = at.get(leg.to_stop_id)
    if (!from || !to) continue
    if (leg.geometry && leg.geometry.length >= 2) lines.push({ coordinates: leg.geometry, computed: true })
    else lines.push({ coordinates: [from, to], computed: false })
  }
  return lines
}
