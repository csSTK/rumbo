import type { RumboDb, SyncedRow } from '../../shared/offline/db'
import { enqueueChange } from '../../shared/offline/outbox'
import { CATEGORY_MAX, QUANTITY_MAX, TITLE_MAX, type ChecklistItem } from './api'
import { normalizeCategory } from './categories'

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
    private_user_id: null,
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

/**
 * Positions are one sequence for the trip's shared items and one for my private ones (the server
 * keeps them apart), so the merged list shows shared items first, then my private ones.
 */
const spaceOf = (i: { private_user_id: string | null }) => i.private_user_id ?? null
const byOrder = (a: ChecklistItem, b: ChecklistItem) =>
  Number(spaceOf(a) !== null) - Number(spaceOf(b) !== null) || a.position - b.position

/** The trip's live items in list order. */
export async function readChecklist(db: RumboDb, tripId: string): Promise<ChecklistItem[]> {
  const trip = await db.trips.get(tripId)
  if (!trip || !live(trip)) return []
  return (await db.checklist_items.where('trip_id').equals(tripId).toArray())
    .filter(live)
    .map(toItem)
    .sort(byOrder)
}

export interface NewItem {
  title: string
  category?: string | null
  quantity?: number | null
  /** Assigned to me (needs `userId`). */
  assignToMe?: boolean
  /** Private to me, which also assigns it to me (needs `userId`). */
  private?: boolean
}

/**
 * Queues a new item at the end of the list (the server appends too); null for an empty title.
 * `userId` is me: a private or assigned-to-me item sets the local assignee (and private owner)
 * to it, while the server derives both from the caller (it only gets `private: true`).
 */
export async function writeAddItem(
  db: RumboDb,
  tripId: string,
  input: NewItem,
  userId: string | null = null,
): Promise<string | null> {
  const isPrivate = !!input.private && userId !== null
  const mine = isPrivate || (!!input.assignToMe && userId !== null)
  if (input.private && userId === null) return null
  const title = input.title.trim().slice(0, TITLE_MAX)
  if (!title) return null
  // Same mapping as the server: a typed preset label is stored as its key.
  const category = normalizeCategory(input.category?.trim().slice(0, CATEGORY_MAX) ?? null) || null
  const quantity = input.quantity == null ? null : Math.max(1, Math.min(QUANTITY_MAX, Math.round(input.quantity)))
  const id = crypto.randomUUID()
  await enqueueChange(db, 'checklist_items', id, {
    trip_id: tripId,
    title,
    category,
    // Only sent when set, like the server's create default.
    ...(quantity !== null ? { quantity } : {}),
    ...(isPrivate ? { private: true } : mine ? { assignee_user_id: userId } : {}),
  })
  // Only for the local order; the position is never sent, the server appends to the item's space.
  const last = (await readChecklist(db, tripId)).filter((i) => i.id !== id && (spaceOf(i) !== null) === isPrivate).at(-1)
  await db.checklist_items.update(id, {
    position: last ? last.position + 1 : 0,
    ...(isPrivate ? { private_user_id: userId, assignee_user_id: userId } : {}),
  })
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
  items: NewItem[],
  userId: string | null = null,
): Promise<number> {
  const seen = new Set((await readChecklist(db, tripId)).map((i) => normalizeTitle(i.title)))
  let added = 0
  for (const source of items) {
    const key = normalizeTitle(source.title)
    if (!key || seen.has(key)) continue
    seen.add(key)
    const id = await writeAddItem(db, tripId, source, userId)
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
 * unchecked, unassigned items, skipping titles already present (case-insensitive). My own private
 * items of the source (the only private ones in the store) are copied as private for me; shared
 * ones as shared. Returns how many were added.
 */
export async function writeCopyItems(
  db: RumboDb,
  fromTripId: string,
  toTripId: string,
  userId: string | null = null,
): Promise<number> {
  if (fromTripId === toTripId) return 0
  const source = (await readChecklist(db, fromTripId)).map((i) => ({
    title: i.title,
    category: i.category,
    quantity: i.quantity,
    private: userId !== null && i.private_user_id === userId,
  }))
  return writeAddItems(db, toTripId, source, userId)
}

/**
 * Makes an item private to me or shared again. Private needs me as the assignee (the server
 * sets it); only the owner can share a private item back (the assignee stays).
 */
export async function writeSetPrivate(db: RumboDb, id: string, makePrivate: boolean, userId: string | null): Promise<void> {
  const row = await db.checklist_items.get(id)
  if (!row || userId === null) return
  const owner = (row as { private_user_id?: string | null }).private_user_id ?? null
  if (!makePrivate && owner !== userId) return
  if (makePrivate && owner !== null) return
  await enqueueChange(db, 'checklist_items', id, { private: makePrivate })
  // The server appends it to the other position space.
  const last = (await readChecklist(db, row.trip_id as string))
    .filter((i) => i.id !== id && (spaceOf(i) !== null) === makePrivate)
    .at(-1)
  const position = last ? last.position + 1 : 0
  await db.checklist_items.update(
    id,
    makePrivate ? { private_user_id: userId, assignee_user_id: userId, position } : { private_user_id: null, position },
  )
}

export async function writeCheckItem(db: RumboDb, id: string, checked: boolean, userId: string | null): Promise<void> {
  if (!(await db.checklist_items.get(id))) return
  const checkedAt = checked ? new Date().toISOString() : null
  await enqueueChange(db, 'checklist_items', id, { checked_at: checkedAt })
  await db.checklist_items.update(id, { checked_by_user_id: checked ? userId : null })
}

export async function writeAssignItem(db: RumboDb, id: string, userId: string | null): Promise<void> {
  const row = await db.checklist_items.get(id)
  // A private item stays assigned to its owner (the server refuses anything else).
  if (!row || (row as { private_user_id?: string | null }).private_user_id) return
  await enqueueChange(db, 'checklist_items', id, { assignee_user_id: userId })
}

/** Sets the quantity (clamped to 1..999) or clears it with null; other edits never send the field. */
export async function writeQuantityItem(db: RumboDb, id: string, quantity: number | null): Promise<void> {
  if (!(await db.checklist_items.get(id))) return
  const value = quantity === null ? null : Math.max(1, Math.min(QUANTITY_MAX, Math.round(quantity)))
  await enqueueChange(db, 'checklist_items', id, { quantity: value })
}

/**
 * Steps the quantity by `delta` against the stored row, so taps before a re-render each count.
 * Stepping below 1 clears it; an unset quantity starts from 0 (so +1 gives 1, -1 stays unset).
 */
export async function writeQuantityStep(db: RumboDb, id: string, delta: number): Promise<void> {
  await db.transaction('rw', [db.checklist_items, db.outbox, db.meta], async () => {
    const row = await db.checklist_items.get(id)
    if (!row) return
    const current = (row as { quantity?: number | null }).quantity ?? null
    const next = (current ?? 0) + delta
    if (current === null && next < 1) return
    await writeQuantityItem(db, id, next < 1 ? null : next)
  })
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
  const old = await readChecklist(db, row.trip_id as string)
  const from = old.findIndex((i) => i.id === id)
  if (from < 0) return
  // `index` is in the merged list; the server numbers each item's own space (shared items, or my
  // private ones), so move it there and send the position at its new place among its peers.
  const peer = (i: ChecklistItem) => (spaceOf(i) !== null) === (spaceOf(old[from]) !== null)
  const slots = old.filter(peer).map((i) => i.position)
  const target = Math.max(0, Math.min(index, old.length - 1))
  const order = old.filter((i) => i.id !== id)
  order.splice(target, 0, old[from])
  const space = order.filter(peer)
  await db.transaction('rw', db.checklist_items, async () => {
    for (const [i, item] of space.entries()) {
      if (item.position !== slots[i]) await db.checklist_items.update(item.id, { position: slots[i] })
    }
  })
  await enqueueChange(db, 'checklist_items', id, { position: slots[space.findIndex((i) => i.id === id)] })
}

/** A removed item and its place in the list, so Undo can put it back where it was. */
export interface RemovedItem {
  item: ChecklistItem
  /** Index in the merged list (shared items first, then my private ones). */
  index: number
}

/** Removes an item; returns what Undo needs (null when it was already gone). */
export async function writeDeleteItem(db: RumboDb, id: string): Promise<RemovedItem | null> {
  const row = await db.checklist_items.get(id)
  if (!row || !live(row)) return null
  const list = await readChecklist(db, row.trip_id as string)
  const index = list.findIndex((i) => i.id === id)
  const item = list[index] ?? toItem(row)
  await enqueueChange(db, 'checklist_items', id, {}, { deleted: true })
  return { item, index: Math.max(0, index) }
}

/**
 * Undo of writeDeleteItem: adds the item again (a new row) with its title, category, quantity,
 * assignee, private flag and checked state, at its old place. Works offline like any other add.
 * Null when it cannot be put back (a private item of someone else).
 */
export async function writeRestoreItem(db: RumboDb, removed: RemovedItem, userId: string | null): Promise<string | null> {
  const { item, index } = removed
  const isPrivate = item.private_user_id !== null
  if (isPrivate && item.private_user_id !== userId) return null
  // One transaction, so the list never shows the item half restored.
  return db.transaction('rw', [...db.tables], async () => {
    const id = await writeAddItem(
      db,
      item.trip_id,
      { title: item.title, category: item.category, quantity: item.quantity, private: isPrivate },
      userId,
    )
    if (!id) return null
    if (!isPrivate && item.assignee_user_id) await writeAssignItem(db, id, item.assignee_user_id)
    if (item.checked_at) await writeCheckItem(db, id, true, item.checked_by_user_id)
    await writeMoveItem(db, id, index)
    return id
  })
}
