import { liveQuery } from 'dexie'
import { ApiError } from '../api/apiFetch'
import { fetchAttachment } from '../../features/bookings/api'
import { db } from './db'
import { StaleStoreError, storeGuard } from './userKey'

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

/** A ticket download that takes longer is aborted and counts as a normal failure, so one stalled fetch cannot block the run chain. */
export const ATTACHMENT_FETCH_TIMEOUT_MS = 30_000
/** Stored tickets of one trip above this total size get a heads-up in the UI. */
export const TICKETS_WARN_BYTES = 100 * 1024 * 1024

/** Dexie wraps the browser's DOMException in its own error class, so match on the name (also inside `inner`). */
const isQuotaError = (error: unknown): boolean => {
  if (typeof error !== 'object' || error === null) return false
  const e = error as { name?: unknown; code?: unknown; inner?: unknown }
  return (
    e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED' || e.code === 22 || isQuotaError(e.inner)
  )
}

/** The version of a booking's ticket; rows pulled before `attachment_version` existed fall back to the booking `version`. */
export const attachmentVersion = (b: { version: number; attachment_version?: unknown }): number =>
  typeof b.attachment_version === 'number' ? b.attachment_version : b.version

let epoch = 0
/** Tickets the server answered 404 for, by booking id and the version asked: not retried until the version changes. */
const missing = new Map<string, number>()
let chain: Promise<unknown> = Promise.resolve()

export type ReconcileResult = { failed: number; quotaExceeded?: true }

/**
 * Brings the stored tickets in line with the local rows: tickets of trips that are marked
 * offline and still on the device are downloaded or refreshed when the booking's attachment
 * version changed (`attachment_version`, so a title edit does not refetch); tickets of removed tickets/bookings/trips (and trips that left the device) are
 * deleted. Runs one at a time. Returns how many downloads failed (they are retried on the next run)
 * and `quotaExceeded` when the device had no room to store a ticket (not counted in `failed`:
 * retrying does not help until space is freed). Every run also sets or clears the storage-full
 * flag of each marked trip (`ticketsQuotaFlag`), so the map control can show it without a manual retry.
 */
export function reconcileAttachments(): Promise<ReconcileResult> {
  const requested = epoch
  const run = chain.then(() => reconcile(requested))
  chain = run.catch(() => undefined)
  return run
}

async function reconcile(started: number): Promise<ReconcileResult> {
  if (epoch !== started) return { failed: 0 }
  // `epoch` is this tab's only: a wipe or user switch in another tab shows in the store.
  let assertFresh: () => Promise<void>
  try {
    assertFresh = await storeGuard(db)
  } catch (error) {
    if (error instanceof StaleStoreError) return { failed: 0 }
    throw error
  }
  const marked = (await db.offline_trips.toArray()).map((m) => m.trip_id)
  const [trips, members] = await Promise.all([db.trips.bulkGet(marked), db.memberships.bulkGet(marked)])
  const kept = marked.filter((_, i) => trips[i] && !trips[i].deleted_at && members[i])
  const dropped = marked.filter((id) => !kept.includes(id))
  await db.offline_trips.bulkDelete(dropped)
  // A toggle must not outlive its mark: if the trip comes back, a map Remove has to release its tickets again.
  await db.meta.bulkDelete(dropped.map(keepTicketsKey))

  const wanted = new Map<string, { trip: string; version: number }>()
  for (const trip of kept) {
    await db.bookings
      .where('trip_id')
      .equals(trip)
      .each((b) => {
        if (!b.deleted_at && b.has_attachment === true) wanted.set(b.id, { trip, version: attachmentVersion(b) })
      })
  }
  const stale = (await db.attachments.toCollection().primaryKeys()).filter((id) => !wanted.has(id))
  if (stale.length > 0) await Promise.all([db.attachments.bulkDelete(stale), db.attachment_files.bulkDelete(stale)])

  let failed = 0
  let quotaExceeded = false
  const fullTrips = new Set<string>()
  const result = (): ReconcileResult => (quotaExceeded ? { failed, quotaExceeded } : { failed })
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return result()
  const entries = [...wanted]
  for (let i = 0; i < entries.length; i += 1) {
    const [id, { trip, version }] = entries[i]
    if (epoch !== started) break
    if (await isCurrent(id, version)) continue
    let data: ArrayBuffer
    let blob: Blob
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), ATTACHMENT_FETCH_TIMEOUT_MS)
    try {
      blob = await fetchAttachment(trip, id, controller.signal)
      data = await blob.arrayBuffer()
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) missing.set(id, version)
      else failed += 1
      continue
    } finally {
      clearTimeout(timer)
    }
    if (epoch !== started) break // signed out meanwhile: the wipe must stay empty
    try {
      await db.transaction('rw', db.attachments, db.attachment_files, db.meta, async () => {
        await assertFresh()
        await db.attachment_files.put({ booking_id: id, data })
        await db.attachments.put({ booking_id: id, trip_id: trip, version, type: blob.type, size: data.byteLength })
      })
    } catch (error) {
      if (error instanceof StaleStoreError) return result()
      if (isQuotaError(error)) {
        quotaExceeded = true
        fullTrips.add(trip)
        // The remaining tickets would fail the same way: flag every trip that is still waiting for one.
        for (const [restId, rest] of entries.slice(i + 1)) {
          if (!(await isCurrent(restId, rest.version))) fullTrips.add(rest.trip)
        }
        break
      }
      failed += 1
    }
  }
  if (epoch === started) await syncTicketsQuotaFlags(marked, fullTrips)
  return result()
}

/** True when the stored ticket is already at this attachment version, or the server said it does not exist at it. */
async function isCurrent(id: string, version: number): Promise<boolean> {
  return (await db.attachments.get(id))?.version === version || missing.get(id) === version
}

const ticketsQuotaKey = (tripId: string) => `ticketsQuota:${tripId}`

/**
 * Whether a background or manual sync could not store a ticket of this trip because the device is full.
 * Cleared when a later sync stores the trip's tickets. Read by OfflineMapControl to show the storage-full message.
 */
export async function ticketsQuotaFlag(tripId: string): Promise<boolean> {
  return (await db.getMeta<boolean>(ticketsQuotaKey(tripId))) === true
}

/** Sets the storage-full flag of the trips that hit it in this run and clears it for the other marked trips. */
async function syncTicketsQuotaFlags(tripIds: string[], full: Set<string>): Promise<void> {
  for (const trip of tripIds) {
    const key = ticketsQuotaKey(trip)
    const flagged = await ticketsQuotaFlag(trip)
    if (full.has(trip) && !flagged) await db.setMeta(key, true)
    else if (!full.has(trip) && flagged) await db.meta.delete(key)
  }
}

/** Marks the trip offline and downloads its tickets. */
export async function markTripOffline(tripId: string): Promise<ReconcileResult> {
  await db.offline_trips.put({ trip_id: tripId })
  return reconcileAttachments()
}

const keepTicketsKey = (tripId: string) => `keepTickets:${tripId}`

/** Whether the "keep tickets offline" toggle of this trip is on (a per-device choice, independent of the offline map). */
export async function keepTicketsFlag(tripId: string): Promise<boolean> {
  return (await db.getMeta<boolean>(keepTicketsKey(tripId))) === true
}

/** Turns the "keep tickets offline" toggle on: remembers it, marks the trip and downloads its tickets (no map tiles). */
export async function keepTicketsOffline(tripId: string): Promise<ReconcileResult> {
  await db.setMeta(keepTicketsKey(tripId), true)
  return markTripOffline(tripId)
}

/** Turns the toggle off. The tickets are deleted too unless the offline map is active, which keeps them. */
export async function stopKeepingTickets(tripId: string, mapActive: boolean): Promise<void> {
  await db.meta.delete(keepTicketsKey(tripId))
  if (!mapActive) await unmarkTripOffline(tripId)
}

/** Releases the mark (the offline map is removed) and deletes the trip's tickets, unless the "keep tickets" toggle is on. */
export async function unmarkTripOffline(tripId: string): Promise<void> {
  if (await keepTicketsFlag(tripId)) return
  await db.offline_trips.delete(tripId)
  await db.meta.delete(ticketsQuotaKey(tripId))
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
      rows.map((b) => `${b.id}:${attachmentVersion(b)}:${b.has_attachment}:${b.deleted_at ?? ''}`).join(),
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
