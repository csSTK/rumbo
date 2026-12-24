import { i18n } from '../../shared/i18n'
import type { Day, Lodging, PlaceBrief, Stay, Trip } from '../trips/api'
import type { Booking } from '../bookings/api'
import { bookingZones } from '../bookings/zones'
import { bookingTitle, isTransport } from '../bookings/transport'
import { isValidZone, vtimezoneLines, zonedStamp } from './vtimezone'

export interface IcsOptions {
  /** Booking place ids (start_place_id) to their places, for LOCATION. */
  places?: Map<string, PlaceBrief>
  /** The trip's stays, to name a day without title after its stay's place. */
  stays?: Stay[]
  /** The trip's lodgings: an all-day event each, from the first night to the check-out date. */
  lodgings?: Lodging[]
  /** Place id to its street address (from the local store): a lodging's LOCATION, else its name. */
  addresses?: Map<string, string>
  /** DTSTAMP; defaults to now. */
  now?: Date
}

const encoder = new TextEncoder()
const HOUR_MS = 3_600_000

/** RFC 5545 TEXT escaping: backslash, semicolon, comma and line breaks. */
export function escapeText(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/;/g, String.raw`\;`).replace(/,/g, '\\,').replace(/\r\n|\r|\n/g, '\\n')
}

/** Folds a content line at 75 octets (continuations start with a space), never inside a UTF-8 character. */
export function foldLine(line: string): string {
  const out: string[] = []
  let current = ''
  let size = 0
  let limit = 75
  for (const ch of line) {
    const n = encoder.encode(ch).length
    if (size + n > limit) {
      out.push(current)
      current = ' '
      size = 1
      limit = 75
    }
    current += ch
    size += n
  }
  out.push(current)
  return out.join('\r\n')
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0')

function utcStamp(d: Date): string {
  return `${pad(d.getUTCFullYear(), 4)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
}

/** A booking's start as a valid date, or null when it has none (or it cannot be read). */
function bookingStart(b: Booking): Date | null {
  if (!b.starts_at) return null
  const start = new Date(b.starts_at)
  return Number.isNaN(start.getTime()) ? null : start
}

/** Whether buildIcs would write any event: an all-day event per day (needs a start_date) or a dated booking. */
export function hasCalendarEvents(trip: Trip, days: Day[], bookings: Booking[]): boolean {
  if (trip.start_date && days.length > 0) return true
  return bookings.some((b) => bookingStart(b) !== null)
}

function dateValue(iso: string, plusDays: number): string {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + plusDays)
  return `${pad(d.getUTCFullYear(), 4)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`
}

/** An RFC 5545 calendar: an all-day event per day (needs trip.start_date) and a timed event per booking with a start (in the place's time zone with a VTIMEZONE per zone, UTC without one). */
export function buildIcs(trip: Trip, days: Day[], bookings: Booking[], opts: IcsOptions = {}): string {
  const stamp = utcStamp(opts.now ?? new Date())
  const lines: string[] = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Rumbo//Trip export//EN', 'CALSCALE:GREGORIAN']
  lines.push(`X-WR-CALNAME:${escapeText(i18n.t('calendar:calendarName', { title: trip.title }))}`)

  const ordered = [...days].sort((a, b) => a.position - b.position)
  if (trip.start_date) {
    const stayPlace = new Map<string, string>()
    for (const s of opts.stays ?? []) stayPlace.set(s.id, s.place.name)
    ordered.forEach((day, i) => {
      const stops = [...day.stops].sort((a, b) => a.position - b.position)
      const title =
        day.title?.trim() || (day.stay_id ? stayPlace.get(day.stay_id) : undefined) || stops[0]?.place.name || ''
      const n = i + 1
      lines.push(
        'BEGIN:VEVENT',
        `UID:${day.id}@rumbo`,
        `DTSTAMP:${stamp}`,
        `DTSTART;VALUE=DATE:${dateValue(trip.start_date as string, i)}`,
        `DTEND;VALUE=DATE:${dateValue(trip.start_date as string, i + 1)}`,
        `SUMMARY:${escapeText(title ? i18n.t('calendar:day', { n, title }) : i18n.t('calendar:dayOnly', { n }))}`,
      )
      const originName = trip.origin?.name.trim()
      const parts = stops.map((s) => s.place.name)
      if (originName && i === 0) parts.unshift(i18n.t('calendar:start', { place: originName }))
      if (originName && i === ordered.length - 1) parts.push(i18n.t('calendar:back', { place: originName }))
      const description = parts.join('\n')
      if (description) lines.push(`DESCRIPTION:${escapeText(description)}`)
      lines.push('END:VEVENT')
    })

    // Night i belongs to ordered day i: the stay runs from its first day's date to the day after its last day.
    const dayIndex = new Map(ordered.map((d, i) => [d.id, i]))
    for (const l of opts.lodgings ?? []) {
      const idx = l.days.map((d) => dayIndex.get(d.id)).filter((i): i is number => i !== undefined)
      if (idx.length === 0) continue
      lines.push(
        'BEGIN:VEVENT',
        `UID:${l.id}@rumbo`,
        `DTSTAMP:${stamp}`,
        `DTSTART;VALUE=DATE:${dateValue(trip.start_date as string, Math.min(...idx))}`,
        `DTEND;VALUE=DATE:${dateValue(trip.start_date as string, Math.max(...idx) + 1)}`,
        `SUMMARY:${escapeText(i18n.t('export:ics.lodging', { place: l.place.name.trim() || i18n.t('export:gpx.lodgingFallback') }))}`,
      )
      const where = opts.addresses?.get(l.place.id)?.trim() || l.place.name.trim()
      if (where) lines.push(`LOCATION:${escapeText(where)}`)
      lines.push('END:VEVENT')
    }
  }

  // The same zones as the bookings list and the day view: the place zone, else the booking's own.
  const placeZones = new Map<string, string>()
  for (const [id, p] of opts.places ?? []) if (p.timezone && isValidZone(p.timezone)) placeZones.set(id, p.timezone)
  const zoneInstants = new Map<string, number[]>()
  const eventLines: string[] = []
  for (const b of bookings) {
    const start = bookingStart(b)
    if (!start) continue
    const parsedEnd = b.ends_at ? new Date(b.ends_at) : null
    const end = parsedEnd && !Number.isNaN(parsedEnd.getTime()) && parsedEnd > start ? parsedEnd : new Date(start.getTime() + HOUR_MS)
    const typeKey = `bookings:type.${b.type}`
    const typeLabel = i18n.exists(typeKey) ? i18n.t(typeKey) : b.type
    // Transport with both places reads like the app: 'IC 521 · Lisboa → Porto'.
    const routed = isTransport(b) && b.start_place_id && b.end_place_id && opts.places?.get(b.start_place_id) && opts.places.get(b.end_place_id)
    const summary = routed
      ? bookingTitle(b, opts.places)
      : b.provider ? i18n.t('calendar:booking', { type: typeLabel, provider: b.provider }) : typeLabel
    const location =
      (b.start_place_id ? opts.places?.get(b.start_place_id)?.name : undefined) ||
      [b.details.address, b.details.pickup_location].find((v): v is string => typeof v === 'string' && v !== '')
    const { start: startZone, end: endZone } = bookingZones(b, placeZones)
    // A start place without a time zone keeps DTSTART in UTC; a missing end zone follows the start zone.
    const at = (zone: string | null, d: Date) => {
      if (!zone) return `:${utcStamp(d)}`
      zoneInstants.set(zone, [...(zoneInstants.get(zone) ?? []), d.getTime()])
      return `;TZID=${zone}:${zonedStamp(zone, d.getTime())}`
    }
    eventLines.push(
      'BEGIN:VEVENT',
      `UID:${b.id}@rumbo`,
      `DTSTAMP:${stamp}`,
      `DTSTART${at(startZone, start)}`,
      `DTEND${at(endZone, end)}`,
      `SUMMARY:${escapeText(summary)}`,
    )
    if (location) eventLines.push(`LOCATION:${escapeText(location)}`)
    if (b.confirmation_code) eventLines.push(`DESCRIPTION:${escapeText(i18n.t('calendar:confirmation', { code: b.confirmation_code }))}`)
    eventLines.push('END:VEVENT')
  }
  for (const [zone, instants] of [...zoneInstants].sort(([a], [b]) => a.localeCompare(b))) lines.push(...vtimezoneLines(zone, instants))
  lines.push(...eventLines)

  lines.push('END:VCALENDAR')
  return lines.map(foldLine).join('\r\n') + '\r\n'
}
