import type { RumboDb, SyncedRow } from '../../shared/offline/db'
import { enqueueChange } from '../../shared/offline/outbox'
import type { Booking, BookingInput } from './api'

/**
 * Bookings as the UI sees them: read from Dexie, written to Dexie plus the outbox (same code
 * online and offline; the sync engine pushes). Tombstones and bookings of deleted trips stay hidden.
 */

const live = (row: SyncedRow) => !row.deleted_at

function toBooking(row: SyncedRow): Booking {
  const { deleted_at: _tombstone, ...rest } = row
  return {
    stop_id: null,
    provider: null,
    confirmation_code: null,
    starts_at: null,
    ends_at: null,
    start_place_id: null,
    end_place_id: null,
    price_minor: null,
    currency: null,
    details: {},
    has_attachment: false,
    source: 'manual',
    traveller_ids: [],
    ...(rest as unknown as Partial<Booking>),
    id: row.id,
    version: row.version,
    trip_id: row.trip_id as string,
    type: (rest as { type?: string }).type ?? 'other',
  }
}

/** By start time, bookings without one last. */
function byStart(a: Booking, b: Booking): number {
  if (a.starts_at === b.starts_at) return 0
  if (a.starts_at === null) return 1
  if (b.starts_at === null) return -1
  return a.starts_at < b.starts_at ? -1 : 1
}

export async function readBookings(db: RumboDb, tripId: string): Promise<Booking[]> {
  const trip = await db.trips.get(tripId)
  if (!trip || !live(trip)) return []
  return (await db.bookings.where('trip_id').equals(tripId).toArray()).filter(live).map(toBooking).sort(byStart)
}

export async function readBooking(db: RumboDb, id: string): Promise<Booking | null> {
  const row = await db.bookings.get(id)
  if (!row || !live(row)) return null
  const trip = await db.trips.get(row.trip_id as string)
  return trip && live(trip) ? toBooking(row) : null
}

/** Queues a new booking; returns its id. `source` and `has_attachment` are server-owned (ignored on push). */
export async function writeCreateBooking(db: RumboDb, tripId: string, input: BookingInput): Promise<string> {
  const id = crypto.randomUUID()
  await enqueueChange(db, 'bookings', id, {
    trip_id: tripId,
    ...input,
    has_attachment: false,
    source: 'manual',
  })
  return id
}

export async function writePatchBooking(db: RumboDb, id: string, patch: Partial<BookingInput>): Promise<void> {
  const row = await db.bookings.get(id)
  if (!row || !live(row)) return
  await enqueueChange(db, 'bookings', id, patch)
}

export async function writeDeleteBooking(db: RumboDb, id: string): Promise<void> {
  if (!(await db.bookings.get(id))) return
  await enqueueChange(db, 'bookings', id, {}, { deleted: true })
}
