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
  input: { title: string; category?: string | null },
): Promise<string | null> {
  const title = input.title.trim().slice(0, TITLE_MAX)
  if (!title) return null
  const category = input.category?.trim().slice(0, CATEGORY_MAX) || null
  const id = crypto.randomUUID()
  await enqueueChange(db, 'checklist_items', id, { trip_id: tripId, title, category })
  // Only for the local order; the position is never sent, the server appends.
  const last = (await readChecklist(db, tripId)).filter((i) => i.id !== id).at(-1)
  await db.checklist_items.update(id, { position: last ? last.position + 1 : 0 })
  return id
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
