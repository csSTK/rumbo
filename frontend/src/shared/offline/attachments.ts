import { liveQuery } from 'dexie'
import { ApiError } from '../api/apiFetch'
import { fetchAttachment } from '../../features/bookings/api'
import { db } from './db'

/**
 * Booking tickets kept on the device for trips marked "available offline". The service worker
 * never caches /api, so the files are stored here, in the same Dexie database as the synced
 * rows: `clearAll` (sign-out, user change) wipes them with everything else and an upgrade
 * keeps earlier data. Bytes are stored as ArrayBuffers in `attachment_files`, separate from the
 * small `attachments` index, so sizes and versions can be read without loading any file.
 */

export async function readAttachment(bookingId: string): Promise<{ blob: Blob; version: number } | undefined> {
  const [info, file] = await Promise.all([db.attachments.get(bookingId), db.attachment_files.get(bookingId)])
  if (!info || !file) return undefined
  return { blob: new Blob([new Uint8Array(file.data)], { type: info.type }), version: info.version }
}

export async function attachmentBytes(tripId: string): Promise<number> {
  let total = 0
  await db.attachments.where('trip_id').equals(tripId).each((a) => void (total += a.size))
  return total
}

export function attachmentCount(tripId: string): Promise<number> {
  return db.attachments.where('trip_id').equals(tripId).count()
}

let epoch = 0
/** Tickets the server answered 404 for, by booking id and the version asked: not retried until the version changes. */
const missing = new Map<string, number>()
let chain: Promise<unknown> = Promise.resolve()

/**
 * Brings the stored tickets in line with the local rows: tickets of trips that are marked
 * offline and still on the device are downloaded or refreshed when the booking `version`
 * changed; tickets of removed tickets/bookings/trips (and trips that left the device) are
 * deleted. Runs one at a time. Returns how many downloads failed (they are retried on the next run).
 */
export function reconcileAttachments(): Promise<{ failed: number }> {
  const requested = epoch
  const run = chain.then(() => reconcile(requested))
  chain = run.catch(() => undefined)
  return run
}

async function reconcile(started: number): Promise<{ failed: number }> {
  if (epoch !== started) return { failed: 0 }
  const marked = (await db.offline_trips.toArray()).map((m) => m.trip_id)
  const [trips, members] = await Promise.all([db.trips.bulkGet(marked), db.memberships.bulkGet(marked)])
  const kept = marked.filter((_, i) => trips[i] && !trips[i].deleted_at && members[i])
  await db.offline_trips.bulkDelete(marked.filter((id) => !kept.includes(id)))

  const wanted = new Map<string, { trip: string; version: number }>()
  for (const trip of kept) {
    await db.bookings
      .where('trip_id')
      .equals(trip)
      .each((b) => {
        if (!b.deleted_at && b.has_attachment === true) wanted.set(b.id, { trip, version: b.version })
      })
  }
  const stale = (await db.attachments.toCollection().primaryKeys()).filter((id) => !wanted.has(id))
  if (stale.length > 0) await Promise.all([db.attachments.bulkDelete(stale), db.attachment_files.bulkDelete(stale)])

  let failed = 0
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return { failed }
  for (const [id, { trip, version }] of wanted) {
    if (epoch !== started) break
    if ((await db.attachments.get(id))?.version === version || missing.get(id) === version) continue
    try {
      const blob = await fetchAttachment(trip, id)
      const data = await blob.arrayBuffer()
      if (epoch !== started) break // signed out meanwhile: the wipe must stay empty
      await db.transaction('rw', db.attachments, db.attachment_files, async () => {
        await db.attachment_files.put({ booking_id: id, data })
        await db.attachments.put({ booking_id: id, trip_id: trip, version, type: blob.type, size: data.byteLength })
      })
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) missing.set(id, version)
      else failed += 1
    }
  }
  return { failed }
}

/** Marks the trip offline and downloads its tickets. */
export async function markTripOffline(tripId: string): Promise<{ failed: number }> {
  await db.offline_trips.put({ trip_id: tripId })
  return reconcileAttachments()
}

/** Forgets the mark and deletes the trip's tickets. */
export async function unmarkTripOffline(tripId: string): Promise<void> {
  await db.offline_trips.delete(tripId)
  await reconcileAttachments()
}

let subscription: { unsubscribe: () => void } | null = null
const onOnline = () => void reconcileAttachments()

/** Keeps tickets current: runs on start, whenever the marks or the rows they depend on change, and when back online. */
export function startAttachmentSync(): void {
  if (subscription) return
  subscription = liveQuery(async () => {
    const marked = (await db.offline_trips.toArray()).map((m) => m.trip_id)
    const rows = await db.bookings.where('trip_id').anyOf(marked).toArray()
    return [
      marked.join(),
      rows.map((b) => `${b.id}:${b.version}:${b.has_attachment}:${b.deleted_at ?? ''}`).join(),
      (await db.trips.bulkGet(marked)).map((t) => t?.deleted_at ?? (t ? '' : 'gone')).join(),
      (await db.memberships.bulkGet(marked)).map((m) => m?.role ?? 'none').join(),
    ].join('|')
  }).subscribe({ next: () => void reconcileAttachments(), error: () => undefined })
  window.addEventListener('online', onOnline)
}

/** Stops the loop and waits for a run in flight; writes of that run are dropped (call before a wipe). */
export async function stopAttachmentSync(): Promise<void> {
  epoch += 1
  missing.clear()
  subscription?.unsubscribe()
  subscription = null
  window.removeEventListener('online', onOnline)
  await chain
}
