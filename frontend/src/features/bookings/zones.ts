import { i18n } from '../../shared/i18n'
import { db } from '../../shared/offline/db'
import { useLive } from '../../shared/offline/useLive'
import { isTransport, zoneOf } from './transport'
import type { Booking } from './api'
import { knownZone, localDate, timeOfDay, weekdayDate } from './dates'

/** IANA zones by place id (only places with a known zone). */
export type PlaceZones = ReadonlyMap<string, string>

/** The zones a booking's start and end are shown in, with the day view's precedence (`zoneOf`: the place's zone, else the booking's own). The end zone falls back to the start zone. null = the device zone. */
export function bookingZones(b: Pick<Booking, 'timezone' | 'start_place_id' | 'end_place_id'>, placeZones?: PlaceZones): { start: string | null; end: string | null } {
  const zoneIn = (id: string | null) => zoneOf({ name: '', timezone: id ? (placeZones?.get(id) ?? null) : null }, b as Booking)
  const start = zoneIn(b.start_place_id)
  const end = (b.end_place_id && placeZones?.get(b.end_place_id) ? zoneIn(b.end_place_id) : null) ?? start
  return { start, end }
}

/** Zones of the places the bookings point to, from the local store (live). */
export function usePlaceZones(bookings: Booking[] | undefined): PlaceZones | undefined {
  const ids = [...new Set((bookings ?? []).flatMap((b) => [b.start_place_id, b.end_place_id]).filter((id): id is string => !!id))].sort()
  return useLive(async () => {
    const rows = await db.places.bulkGet(ids)
    const zones = new Map<string, string>()
    for (const r of rows) {
      const zone = knownZone(r?.timezone as string | null | undefined)
      if (r && zone) zones.set(r.id, zone)
    }
    return zones
  }, [ids.join(',')])
}

/** Whole days from the start's local date (start zone) to the end's (end zone); 0 without both instants. */
export function endDayOffset(b: Booking, placeZones?: PlaceZones): number {
  if (!b.starts_at || !b.ends_at) return 0
  const zones = bookingZones(b, placeZones)
  const from = Date.parse(`${localDate(b.starts_at, zones.start)}T00:00:00Z`)
  const to = Date.parse(`${localDate(b.ends_at, zones.end)}T00:00:00Z`)
  return Math.round((to - from) / 86_400_000)
}

/** The end date of a multi-day booking as "Thu, Nov 13" (in the end zone); null when it ends on its start date. */
export function endDateLabel(b: Booking, placeZones?: PlaceZones): string | null {
  if (!b.ends_at || endDayOffset(b, placeZones) < 1) return null
  const [y, m, d] = localDate(b.ends_at, bookingZones(b, placeZones).end).split('-').map(Number)
  return weekdayDate(new Date(y, m - 1, d))
}

/** "Europe/Madrid" style zone shown next to an arrival time; empty without a zone. */
export function zoneLabel(zone: string | null): string {
  return zone ? zone.replace(/_/g, ' ') : ''
}

export interface TimeRangeParts {
  /** "22:10 – 07:05" (an end date before the end time for multi-day non-transport bookings). */
  head: string
  /** Days the transport arrives later than it departs (0 = same day or not transport). */
  offset: number
  /** " (Europe/Madrid)" when the arrival zone differs from the start zone, else "". */
  tail: string
}

/** The parts of a booking's time range: times in their own place zones, a day offset for transport arriving on a later local date, the arrival zone, and the end date for other multi-day bookings. */
export function timeRangeParts(b: Booking, placeZones?: PlaceZones): TimeRangeParts | null {
  if (!b.starts_at) return null
  const zones = bookingZones(b, placeZones)
  const start = timeOfDay(b.starts_at, zones.start)
  if (!b.ends_at) return { head: start, offset: 0, tail: '' }
  const days = endDayOffset(b, placeZones)
  let end = timeOfDay(b.ends_at, zones.end)
  if (days > 0 && !isTransport(b)) end = `${endDateLabel(b, placeZones)}, ${end}`
  const tail = zones.end !== zones.start && zones.end ? ` (${zoneLabel(zones.end)})` : ''
  return { head: `${start} – ${end}`, offset: days > 0 && isTransport(b) ? days : 0, tail }
}

/** Plain text of the time range, e.g. "10:10 PM – 07:05 AM +1 (Europe/Madrid)". */
export function bookingTimeRange(b: Booking, placeZones?: PlaceZones): string | null {
  const p = timeRangeParts(b, placeZones)
  if (!p) return null
  return `${p.head}${p.offset ? ` ${i18n.t('bookings:list.dayOffset', { n: p.offset })}` : ''}${p.tail}`
}


/** The start date of a booking as "Tue, Nov 10", in its start zone. */
export function startDateLabel(b: Booking, placeZones?: PlaceZones): string | null {
  if (!b.starts_at) return null
  const [y, m, d] = localDate(b.starts_at, bookingZones(b, placeZones).start).split('-').map(Number)
  return weekdayDate(new Date(y, m - 1, d))
}
