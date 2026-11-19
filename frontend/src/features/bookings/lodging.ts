import type { RumboDb } from '../../shared/offline/db'
import type { Day, Lodging, PlaceResult } from '../trips/api'
import { writeAddLodging, writeUpdateLodging } from '../trips/local'
import type { Booking } from './api'

/** Booking types that can be a place to sleep (the server accepts only these). */
export const LODGING_BOOKING_TYPES = ['accommodation', 'campsite']

export const isLodgingBooking = (b: Pick<Booking, 'type'>) => LODGING_BOOKING_TYPES.includes(b.type)

const DAY_MS = 86_400_000

/** The calendar date (YYYY-MM-DD) of an instant in a time zone (the device's when none). */
function dateIn(iso: string, timeZone: string | null): string {
  const d = new Date(iso)
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timeZone ?? undefined, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
  } catch {
    return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
  }
}

/** Date of a trip day: the trip's start date plus its position. */
function dayDate(startDate: string, position: number): string {
  return new Date(Date.parse(`${startDate}T00:00:00Z`) + position * DAY_MS).toISOString().slice(0, 10)
}

/**
 * The days a booking sleeps: dates in [check-in date, check-out date). A booking that reaches
 * outside the trip gets only the overlapping days. Empty without a start date, a check-in or a
 * check-out, or when it spans no night.
 */
export function lodgingDays(booking: Pick<Booking, 'starts_at' | 'ends_at'>, startDate: string | null, days: Day[], timeZone: string | null = null): Day[] {
  if (!startDate || !booking.starts_at || !booking.ends_at) return []
  const from = dateIn(booking.starts_at, timeZone)
  const to = dateIn(booking.ends_at, timeZone)
  return days.filter((d) => {
    const date = dayDate(startDate, d.position)
    return date >= from && date < to
  })
}

export type UseAsLodging = { ok: true; lodgingId: string } | { ok: false; reason: 'no_place' | 'no_days' }

/** Lodging already linked to this booking, if any. */
export const linkedLodging = (lodgings: Lodging[], bookingId: string) => lodgings.find((l) => l.booking_id === bookingId)

/** Days of `dayIds` that sleep at a lodging other than `own`: the caller asks before taking them over. */
export function takenBy(days: Day[], lodgings: Lodging[], own: string | undefined): { day: Day; place: string }[] {
  return days.flatMap((d) => {
    const l = d.lodging_id && d.lodging_id !== own ? lodgings.find((x) => x.id === d.lodging_id) : undefined
    return l ? [{ day: d, place: l.place.name }] : []
  })
}

/** The booking's start place from the local store, shaped for a local lodging write. */
export async function bookingPlace(db: RumboDb, booking: Booking): Promise<PlaceResult | null> {
  if (!booking.start_place_id) return null
  const p = await db.places.get(booking.start_place_id)
  if (!p || p.deleted_at) return null
  return {
    id: p.id,
    name: p.name as string,
    longitude: p.longitude as number,
    latitude: p.latitude as number,
    address: (p.address as string | null | undefined) ?? null,
    country_code: p.country_code as string,
    timezone: (p.timezone as string | null | undefined) ?? null,
    category: (p.category as string | null | undefined) ?? null,
  }
}

/** Creates the lodging for a booking, or updates the one already linked (place and days), via local writes. */
export async function writeUseAsLodging(db: RumboDb, booking: Booking, dayIds: string[], existing: Lodging | undefined): Promise<UseAsLodging> {
  const place = await bookingPlace(db, booking)
  if (!place) return { ok: false, reason: 'no_place' }
  if (dayIds.length === 0) return { ok: false, reason: 'no_days' }
  if (existing) {
    await writeUpdateLodging(db, existing.id, { ...(existing.place_id !== place.id ? { place } : {}), dayIds })
    return { ok: true, lodgingId: existing.id }
  }
  return { ok: true, lodgingId: await writeAddLodging(db, booking.trip_id, place, dayIds, { bookingId: booking.id }) }
}
