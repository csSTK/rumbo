import type { RumboDb, SyncedRow } from '../../shared/offline/db'
import { enqueueChange } from '../../shared/offline/outbox'
import { CATEGORY_MAX, QUANTITY_MAX, TITLE_MAX, type ChecklistItem } from './api'

/**
 * The packing list as the UI sees it: read from Dexie, written to Dexie plus the outbox (same
 * code online and offline; the sync engine pushes). `checked_at` is only a flag to the server,
 * which stamps the time and the checker.
 */

const live = (row: SyncedRow) => !row.deleted_at

function toItem(row: SyncedRow): ChecklistItem {
  const r = row as unknown as Partial<ChecklistItem>
  return {
    category: null,
    quantity: null,
    assignee_user_id: null,
    checked_at: null,
    checked_by_user_id: null,
    position: 0,
    ...r,
    id: row.id,
    version: row.version,
    trip_id: row.trip_id as string,
    title: r.title ?? '',
  }
}

/** The trip's live items in list order. */
export async function readChecklist(db: RumboDb, tripId: string): Promise<ChecklistItem[]> {
  const trip = await db.trips.get(tripId)
  if (!trip || !live(trip)) return []
  return (await db.checklist_items.where('trip_id').equals(tripId).toArray())
    .filter(live)
    .map(toItem)
    .sort((a, b) => a.position - b.position)
}

/** Queues a new item at the end of the list (the server appends too); null for an empty title. */
export async function writeAddItem(
  db: RumboDb,
  tripId: string,
  input: { title: string; category?: string | null; quantity?: number | null },
): Promise<string | null> {
  const title = input.title.trim().slice(0, TITLE_MAX)
  if (!title) return null
  const category = input.category?.trim().slice(0, CATEGORY_MAX) || null
  const quantity = input.quantity == null ? null : Math.max(1, Math.min(QUANTITY_MAX, Math.round(input.quantity)))
  const id = crypto.randomUUID()
  await enqueueChange(db, 'checklist_items', id, {
    trip_id: tripId,
    title,
    category,
    // Only sent when set, like the server's create default.
    ...(quantity !== null ? { quantity } : {}),
  })
  // Only for the local order; the position is never sent, the server appends.
  const last = (await readChecklist(db, tripId)).filter((i) => i.id !== id).at(-1)
  await db.checklist_items.update(id, { position: last ? last.position + 1 : 0 })
  return id
}

export interface CopySource {
  id: string
  title: string
  count: number
}

/** My other (live) trips in the local store that have items, with the item counts. */
export async function readCopySources(db: RumboDb, tripId: string): Promise<CopySource[]> {
  const sources: CopySource[] = []
  for (const trip of (await db.trips.toArray()).filter(live)) {
    if (trip.id === tripId) continue
    const count = (await db.checklist_items.where('trip_id').equals(trip.id).toArray()).filter(live).length
    if (count > 0) sources.push({ id: trip.id, title: (trip as { title?: string }).title ?? '', count })
  }
  return sources.sort((a, b) => a.title.localeCompare(b.title))
}

/** Dedupe key matching the backend `normalize()`: NFKC, casefold (ß -> ss), collapsed whitespace. */
export function normalizeTitle(title: string): string {
  return title.normalize('NFKC').toLowerCase().replaceAll('ß', 'ss').split(/\s+/).filter(Boolean).join(' ')
}

/**
 * Adds several items at the end of the list, in order, skipping blank titles and titles already
 * on the list (case-insensitive). Returns how many were added.
 */
export async function writeAddItems(
  db: RumboDb,
  tripId: string,
  items: { title: string; category?: string | null; quantity?: number | null }[],
): Promise<number> {
  const seen = new Set((await readChecklist(db, tripId)).map((i) => normalizeTitle(i.title)))
  let added = 0
  for (const source of items) {
    const key = normalizeTitle(source.title)
    if (!key || seen.has(key)) continue
    seen.add(key)
    const id = await writeAddItem(db, tripId, source)
    if (!id) continue
    // Send the local position: the outbox has no order of its own (random ids) and the server
    // appends creates in arrival order, so without it a batch would end up shuffled.
    const position = (await db.checklist_items.get(id))?.position
    if (typeof position === 'number') await enqueueChange(db, 'checklist_items', id, { position })
    added += 1
  }
  return added
}

/**
 * Copies another trip's items (title, category, quantity) onto the end of this list as new
 * unchecked, unassigned items, skipping titles already present (case-insensitive). Returns how
 * many were added.
 */
export async function writeCopyItems(db: RumboDb, fromTripId: string, toTripId: string): Promise<number> {
  if (fromTripId === toTripId) return 0
  return writeAddItems(db, toTripId, await readChecklist(db, fromTripId))
}

export async function writeCheckItem(db: RumboDb, id: string, checked: boolean, userId: string | null): Promise<void> {
  if (!(await db.checklist_items.get(id))) return
  const checkedAt = checked ? new Date().toISOString() : null
  await enqueueChange(db, 'checklist_items', id, { checked_at: checkedAt })
  await db.checklist_items.update(id, { checked_by_user_id: checked ? userId : null })
}

export async function writeAssignItem(db: RumboDb, id: string, userId: string | null): Promise<void> {
  if (!(await db.checklist_items.get(id))) return
  await enqueueChange(db, 'checklist_items', id, { assignee_user_id: userId })
}

/** Sets the quantity (clamped to 1..999) or clears it with null; other edits never send the field. */
export async function writeQuantityItem(db: RumboDb, id: string, quantity: number | null): Promise<void> {
  if (!(await db.checklist_items.get(id))) return
  const value = quantity === null ? null : Math.max(1, Math.min(QUANTITY_MAX, Math.round(quantity)))
  await enqueueChange(db, 'checklist_items', id, { quantity: value })
}

export async function writeRenameItem(db: RumboDb, id: string, title: string): Promise<void> {
  const trimmed = title.trim().slice(0, TITLE_MAX)
  if (!trimmed || !(await db.checklist_items.get(id))) return
  await enqueueChange(db, 'checklist_items', id, { title: trimmed })
}

/**
 * Moves an item to `index` in the trip's list. The others shift locally the way the server shifts
 * them; only the moved row is queued.
 */
export async function writeMoveItem(db: RumboDb, id: string, index: number): Promise<void> {
  const row = await db.checklist_items.get(id)
  if (!row) return
  const order = (await readChecklist(db, row.trip_id as string)).filter((i) => i.id !== id)
  const target = Math.max(0, Math.min(index, order.length))
  order.splice(target, 0, toItem(row))
  await db.transaction('rw', db.checklist_items, async () => {
    for (const [position, item] of order.entries()) {
      if (item.id !== id && item.position !== position) await db.checklist_items.update(item.id, { position })
    }
  })
  await enqueueChange(db, 'checklist_items', id, { position: target })
}

export async function writeDeleteItem(db: RumboDb, id: string): Promise<void> {
  if (!(await db.checklist_items.get(id))) return
  await enqueueChange(db, 'checklist_items', id, {}, { deleted: true })
}
