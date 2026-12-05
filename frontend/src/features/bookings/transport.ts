import { currentFormatters } from '../../shared/i18n'
import type { Day, Trip } from '../trips/api'
import { typeLabel, type Booking } from './api'

/** Booking types that move travellers between places. */
export const TRANSPORT_TYPES = ['flight', 'train', 'bus', 'ferry']

export const isTransport = (b: Pick<Booking, 'type'>) => TRANSPORT_TYPES.includes(b.type)

export type TransportRole = 'departs' | 'arrives' | 'overnight'

/** What the helper needs to know of a place (a synced place row has more). */
export interface TransportPlace {
  name: string
  timezone?: string | null
}

export interface TransportRow {
  booking: Booking
  role: TransportRole
  /** "HH:mm" local time: arrival time in the end place's zone for `arrives`, else the departure time in the start place's zone. */
  localTime: string
  /** The IANA zone `localTime` is in; null = the device zone. */
  zone: string | null
  /** Days from the departure date (start place zone) to this row's day; -1 for an arrival the day before. */
  dayOffset: number
  /** Flight, train, line or ferry route number. */
  number: string | null
  fromName: string | null
  toName: string | null
}

const DAY_MS = 86_400_000

function validZone(zone: string | null | undefined): string | null {
  if (!zone) return null
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone })
    return zone
  } catch {
    return null
  }
}

/** The calendar date (YYYY-MM-DD) of an instant in a zone (the device's when none). */
function dateIn(date: Date, zone: string | null): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: zone ?? undefined, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date)
}

function timeIn(date: Date, zone: string | null): string {
  return new Intl.DateTimeFormat(currentFormatters().language, {
    timeZone: zone ?? undefined,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(date)
}

const dayNumber = (date: string) => Math.round(Date.parse(`${date}T00:00:00Z`) / DAY_MS)

function dayDate(startDate: string, position: number): string {
  return new Date(Date.parse(`${startDate}T00:00:00Z`) + position * DAY_MS).toISOString().slice(0, 10)
}

function numberOf(b: Booking): string | null {
  const d = b.details ?? {}
  const key = b.type === 'flight' ? 'flight_number' : b.type === 'train' ? 'train_number' : b.type === 'bus' ? 'line' : 'route_number'
  const v = d[key]
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

/**
 * Zone of one end: the place's, else the booking's own (when it carries one), else the device's (null).
 * Difference to the backend (`backend/src/rumbo/bookings/transport_windows.py`): the backend falls
 * back to the day's first stop zone, then UTC; this helper has no stops, so it uses the device zone.
 * Valid zones agree.
 */
export function zoneOf(place: TransportPlace, booking: Booking): string | null {
  const own = (booking as Booking & { timezone?: unknown }).timezone
  return validZone(place.timezone) ?? validZone(typeof own === 'string' ? own : null)
}

/**
 * The transport bookings that touch a trip day, as rows. The departure date is the date in the start
 * place's zone, the arrival date the one in the end place's zone (same semantics as the backend, which
 * also falls back differently for an invalid zone, see `zoneOf`), so every viewer sees the same days.
 * A booking that arrives on a later local date than it departs is overnight: it adds an `overnight`
 * row on each day from the departure day up to the day before the arrival day.
 * Bookings without both times or both known places are skipped.
 */
export function transportForDay(
  bookings: Booking[],
  places: ReadonlyMap<string, TransportPlace>,
  trip: Pick<Trip, 'start_date'>,
  day: Pick<Day, 'position'>,
): TransportRow[] {
  if (!trip.start_date) return []
  const date = dayDate(trip.start_date, day.position)
  const rows: TransportRow[] = []
  for (const booking of bookings) {
    if (!isTransport(booking) || !booking.starts_at || !booking.ends_at || !booking.start_place_id || !booking.end_place_id) continue
    const from = places.get(booking.start_place_id)
    const to = places.get(booking.end_place_id)
    const start = new Date(booking.starts_at)
    const end = new Date(booking.ends_at)
    if (!from || !to || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) continue
    const fromZone = zoneOf(from, booking)
    const toZone = zoneOf(to, booking)
    const departDate = dateIn(start, fromZone)
    const arriveDate = dateIn(end, toZone)
    const base = { booking, number: numberOf(booking), fromName: from.name, toName: to.name }
    const offset = dayNumber(date) - dayNumber(departDate)
    if (date === departDate) rows.push({ ...base, role: 'departs', localTime: timeIn(start, fromZone), zone: fromZone, dayOffset: 0 })
    if (arriveDate > departDate && date >= departDate && date < arriveDate) {
      rows.push({ ...base, role: 'overnight', localTime: timeIn(start, fromZone), zone: fromZone, dayOffset: offset })
    }
    if (date === arriveDate) {
      rows.push({ ...base, role: 'arrives', localTime: timeIn(end, toZone), zone: toZone, dayOffset: dayNumber(arriveDate) - dayNumber(departDate) })
    }
  }
  return rows
}

/** True when overnight transport carries the travellers through this day's night. */
export const coversNight = (rows: TransportRow[]) => rows.some((r) => r.role === 'overnight')

/** A day outside any stay that has transport: a travel day. */
export const isTravelDay = (day: Pick<Day, 'stay_id'>, rows: TransportRow[]) => !day.stay_id && rows.length > 0

/**
 * The title of a booking in lists, the detail page and Today. Transport with both places reads
 * 'IC 521 · Lisboa → Porto' (without a number 'Lisboa → Porto'); anything else the provider, else the type.
 */
export function bookingTitle(b: Booking, places?: ReadonlyMap<string, Pick<TransportPlace, 'name'>>): string {
  const from = b.start_place_id ? places?.get(b.start_place_id)?.name : undefined
  const to = b.end_place_id ? places?.get(b.end_place_id)?.name : undefined
  if (isTransport(b) && from && to) {
    const number = numberOf(b)
    return `${number ? `${number} · ` : ''}${from} → ${to}`
  }
  return b.provider ?? typeLabel(b.type)
}
