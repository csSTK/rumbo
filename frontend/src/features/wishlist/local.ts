import type { RumboDb, SyncedRow } from '../../shared/offline/db'
import { enqueueChange } from '../../shared/offline/outbox'
import type { PlaceBrief, PlaceResult } from '../trips/api'
import { guardedTransaction } from '../trips/local'
import { CATEGORY_MAX, NOTE_MAX, type WishlistItem } from './api'

/**
 * A trip's wishlist as the UI sees it: read from Dexie, written to Dexie plus the outbox (same code
 * online and offline; the sync engine pushes). Writes need the editor or owner role (a viewer gets
 * a ForbiddenError, like the server would answer). The place of an item is fixed; changing it means
 * deleting the item and adding another. Places must come from server search or import: a place
 * created only on this device is rejected by the server.
 */

const live = (row: SyncedRow) => !row.deleted_at

function toBrief(p: SyncedRow): PlaceBrief {
  return {
    id: p.id,
    name: p.name as string,
    longitude: p.longitude as number,
    latitude: p.latitude as number,
    country_code: p.country_code as string,
    timezone: (p.timezone as string | null | undefined) ?? null,
  }
}

/** The trip's live items in list order, joined with their (live) place. Empty for a missing or deleted trip. */
export async function readWishlist(db: RumboDb, tripId: string): Promise<WishlistItem[]> {
  const trip = await db.trips.get(tripId)
  if (!trip || !live(trip)) return []
  const rows = (await db.wishlist_items.where('trip_id').equals(tripId).toArray()).filter(live)
  const places = new Map(
    (await db.places.bulkGet([...new Set(rows.map((r) => r.place_id as string))]))
      .filter((p): p is SyncedRow => p !== undefined && live(p))
      .map((p) => [p.id, { brief: toBrief(p), address: (p.address as string | null | undefined) ?? null }] as const),
  )
  return rows
    .map((row) => {
      const r = row as unknown as Partial<WishlistItem>
      return {
        note: null,
        category: null,
        added_by_user_id: null,
        position: 0,
        ...r,
        id: row.id,
        version: row.version,
        trip_id: row.trip_id as string,
        place_id: row.place_id as string,
        place: places.get(row.place_id as string)?.brief ?? null,
        address: places.get(row.place_id as string)?.address ?? null,
      }
    })
    .sort((a, b) => a.position - b.position)
}

export interface NewWishlistItem {
  note?: string | null
  category?: string | null
}

const clean = (value: string | null | undefined, max: number): string | null => value?.trim().slice(0, max) || null

/**
 * Appends a place found through search or import (cached locally, not queued: it exists on the
 * server). Returns the item id, or the existing id when the place is already on the list.
 */
export async function writeAddItem(
  db: RumboDb,
  tripId: string,
  place: PlaceResult,
  input: NewWishlistItem = {},
): Promise<string> {
  return (await writeAddItemOutcome(db, tripId, place, input)).id
}

/** Like `writeAddItem`, but also says whether the place was already on the list (`already`). */
export async function writeAddItemOutcome(
  db: RumboDb,
  tripId: string,
  place: PlaceResult,
  input: NewWishlistItem = {},
): Promise<{ id: string; already: boolean }> {
  return guardedTransaction(db, tripId, 'editor', async (tx) => {
    const current = await readWishlist(db, tripId)
    const existing = current.find((i) => i.place_id === place.id)
    if (existing) return { id: existing.id, already: true }
    await tx.cachePlace(place)
    const id = crypto.randomUUID()
    await enqueueChange(db, 'wishlist_items', id, {
      trip_id: tripId,
      place_id: place.id,
      note: clean(input.note, NOTE_MAX),
      category: clean(input.category, CATEGORY_MAX),
    })
    // Only for the local order; the position is never sent, the server appends.
    await db.wishlist_items.update(id, { position: current.length ? current[current.length - 1].position + 1 : 0 })
    return { id, already: false }
  })
}

export interface WishlistPatch {
  note?: string | null
  category?: string | null
}

/** Edits note and/or category (blank clears); only the given fields are queued. */
export async function writePatchItem(db: RumboDb, id: string, patch: WishlistPatch): Promise<void> {
  const row = await db.wishlist_items.get(id)
  if (!row) return
  await guardedTransaction(db, row.trip_id as string, 'editor', async () => {
    const data: Record<string, unknown> = {}
    if ('note' in patch) data.note = clean(patch.note, NOTE_MAX)
    if ('category' in patch) data.category = clean(patch.category, CATEGORY_MAX)
    if (Object.keys(data).length > 0) await enqueueChange(db, 'wishlist_items', id, data)
  })
}

/** Moves an item to `index`; the others shift locally the way the server shifts them, only the moved row is queued. */
export async function writeMoveItem(db: RumboDb, id: string, index: number): Promise<void> {
  const row = await db.wishlist_items.get(id)
  if (!row) return
  const tripId = row.trip_id as string
  await guardedTransaction(db, tripId, 'editor', async () => {
    const old = await readWishlist(db, tripId)
    const from = old.findIndex((i) => i.id === id)
    if (from < 0) return
    const target = Math.max(0, Math.min(index, old.length - 1))
    if (target === from) return
    const order = old.filter((i) => i.id !== id)
    order.splice(target, 0, old[from])
    for (const [i, item] of order.entries()) {
      if (item.position !== i) await db.wishlist_items.update(item.id, { position: i })
    }
    await enqueueChange(db, 'wishlist_items', id, { position: target })
  })
}

/** Removes an item; later ones close the gap locally (the server does the same). */
export async function writeDeleteItem(db: RumboDb, id: string): Promise<void> {
  const row = await db.wishlist_items.get(id)
  if (!row) return
  const tripId = row.trip_id as string
  await guardedTransaction(db, tripId, 'editor', async () => {
    const old = await readWishlist(db, tripId)
    await enqueueChange(db, 'wishlist_items', id, {}, { deleted: true })
    let position = 0
    for (const item of old) {
      if (item.id === id) continue
      if (item.position !== position) await db.wishlist_items.update(item.id, { position })
      position += 1
    }
  })
}
