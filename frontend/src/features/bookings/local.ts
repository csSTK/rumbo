import type { RumboDb, SyncedRow } from '../../shared/offline/db'
import { enqueueChange } from '../../shared/offline/outbox'
import type { Booking, BookingInput } from './api'
import { deviceZone } from './dates'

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

/** Deep equality that ignores object key order (stored JSON and the form rebuild keys differently). */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  return ka.every((k) => k in b && deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
}

const sameInstant = (a: string | null | undefined, b: string | null | undefined) =>
  (a ?? null) === (b ?? null) || (!!a && !!b && Date.parse(a) === Date.parse(b))

/** The columns of `input` that differ from the row the form opened with (travellers compared as a set). */
export function changedBookingColumns(opened: Booking, input: Partial<BookingInput>): Partial<BookingInput> {
  const out: Record<string, unknown> = {}
  const o = opened as unknown as Record<string, unknown>
  for (const [key, value] of Object.entries(input) as [keyof BookingInput, unknown][]) {
    if (value === undefined) continue
    if (key === 'starts_at' || key === 'ends_at') {
      if (!sameInstant(opened[key], value as string | null)) out[key] = value
    } else if (key === 'traveller_ids') {
      const before = [...(opened.traveller_ids ?? [])].sort()
      const after = [...(value as string[])].sort()
      if (JSON.stringify(before) !== JSON.stringify(after)) out[key] = value
    } else if (key === 'timezone') {
      // an unknown stored zone shows as the device zone: another pick is a change, the device zone only with a changed time (below)
      if (opened.timezone ? opened.timezone !== value : value !== (deviceZone() ?? 'UTC')) out[key] = value
    } else if (!deepEqual(o[key] ?? null, value ?? null)) {
      out[key] = value
    }
  }
  if (!opened.timezone && ('starts_at' in out || 'ends_at' in out) && input.timezone) out.timezone = input.timezone
  return out as Partial<BookingInput>
}

/**
 * Queues an edit. With `opened` (the row the edit form started from) only the columns the user changed go out, so a
 * column another member changed since stays theirs; nothing changed queues nothing.
 */
export async function writePatchBooking(db: RumboDb, id: string, patch: Partial<BookingInput>, opened?: Booking): Promise<void> {
  const row = await db.bookings.get(id)
  if (!row || !live(row)) return
  const data = opened ? changedBookingColumns(opened, patch) : patch
  if (Object.keys(data).length === 0) return
  await enqueueChange(db, 'bookings', id, data)
}

export async function writeDeleteBooking(db: RumboDb, id: string): Promise<void> {
  if (!(await db.bookings.get(id))) return
  await enqueueChange(db, 'bookings', id, {}, { deleted: true })
}
