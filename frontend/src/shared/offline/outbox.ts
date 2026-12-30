import Dexie from 'dexie'
import type { OutboxEntry, RumboDb, SyncedRow, SyncTableName } from './db'
import { assertOwnData } from './userKey'

const listeners = new Set<() => void>()

/** Called after every local write; the sync engine uses it to push soon. */
export function onOutboxWrite(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

let lastSeq = 0
/** Strictly increasing, and time-based so it still orders correctly after a reload. */
export function nextSeq(): number {
  lastSeq = Math.max(lastSeq + 1, Date.now())
  return lastSeq
}

/** A new `OutboxEntry.uid`. Not `crypto.randomUUID`: that is missing on an insecure origin. */
export const newEntryUid = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`

/** Whether `a` is the queue entry `b` was read as (possibly edited since), not a later one for the same row. */
export const isSameEntry = (a: OutboxEntry, b: OutboxEntry) => a.uid === b.uid && a.seq === b.seq

/** Meta key saying the user deleted a row whose create (this entry) the server had not confirmed. */
export const forgottenKey = (entry: OutboxEntry) => `forgotten:${entry.uid ?? `${entry.key}:${entry.seq}`}`

/**
 * Refusal codes of an undo (see `UndoDelete` in the backend): its day and stop deletes carry `undo_with`,
 * and the server rejects every change of that undo together.
 */
export const UNDO_REFUSALS: readonly string[] = ['undo_has_content', 'undo_outdated']

/** The most changes one push takes. An undo must fit: its entries are never sent split. */
export const MAX_CHANGES = 500

/** Meta key saying the server refused the undo delete of this outbox key. */
export const undoRefusedKey = (key: string) => `undoRefused:${key}`

/**
 * Meta key saying the server refused an undo, whatever the code (a guarded delete, `forbidden` after a demotion,
 * `not_found`). The group is the chat message id. The card reads it as 'refused' once the rows are back.
 */
export const undoRefusedGroupKey = (group: string) => `undoRefusedGroup:${group}`

/** A deletion held behind a refused earlier step: only an explicit discard clears it, later edits keep it held. */
export const isHeldDeletion = (entry: OutboxEntry, deleting = false) =>
  !!entry.quarantined && !!entry.after?.length && entry.heldByRefusal !== false && (entry.deleted || deleting)

/**
 * Entries waiting on `key` via `after` must not go out once it has left the outbox unacknowledged (rejected, 'theirs' chosen,
 * discarded, or dropped by `reconcileStayAfterTheirs`); they would
 * run without the step they were ordered behind, e.g. a day delete tombstoning a stop whose move was
 * refused). Quarantines them, and transitively their own dependents, so the sync warning shows them
 * and the user can discard them; the flag is stored, so it survives a reload. Call inside a transaction. Returns the keys of the entries it looked at (all dependents).
 */
export async function holdAfterDependents(db: RumboDb, key: string): Promise<string[]> {
  const all = await db.outbox.toArray()
  const gone = new Set([key])
  const held: string[] = []
  for (let grew = true; grew; ) {
    grew = false
    for (const e of all) {
      if (gone.has(e.key) || !e.after?.some((k) => gone.has(k))) continue
      gone.add(e.key)
      grew = true
      if (e.voidIfRefused) {
        await voidColumns(db, e)
        continue
      }
      held.push(e.key)
      if (!e.quarantined || e.heldByRefusal !== true) await db.outbox.put({ ...e, quarantined: true, heldByRefusal: true })
    }
  }
  return held
}

/** Takes the `voidIfRefused` values out of the entry and puts the local row back to `before` there; an entry with nothing else is dropped. */
async function voidColumns(db: RumboDb, entry: OutboxEntry): Promise<void> {
  const { after: _after, voidIfRefused, ...rest } = entry
  const data = { ...entry.data }
  const row = await db.table<SyncedRow, string>(entry.table).get(entry.id)
  for (const [k, v] of Object.entries(voidIfRefused!)) {
    if (data[k] !== v) continue // written again since: the user's own value stays
    delete data[k]
    if (row && entry.before) row[k] = entry.before[k]
  }
  if (row) await db.table<SyncedRow, string>(entry.table).put(row)
  if (Object.keys(data).length > 0) await db.outbox.put({ ...rest, data, rev: entry.rev + 1 })
  else await db.outbox.delete(entry.key)
}

export const outboxKey = (table: SyncTableName, id: string) => `${table}:${id}`

/** The tables the server allows one live row per target in, and the columns naming that target. */
const UNIQUE_TARGETS: Partial<Record<SyncTableName, readonly string[]>> = {
  day_absences: ['day_id', 'user_id'],
  expenses: ['booking_id'],
  private_notes: ['trip_id', 'day_id', 'stop_id'],
}

/** What a create of `data` occupies on the server, or undefined when other rows may share it. */
export function uniqueTarget(table: SyncTableName, data: Record<string, unknown>): string | undefined {
  const columns = UNIQUE_TARGETS[table]
  // An expense without a booking has no target.
  if (!columns || (table === 'expenses' && !data.booking_id)) return undefined
  return [table, ...columns.map((c) => data[c] ?? '')].join(':')
}

/** Per table the columns with something the user typed. A refused create with any of them is kept on the device. */
export const WRITTEN_COLUMNS: Partial<Record<SyncTableName, readonly string[]>> = {
  trips: ['title'],
  days: ['title', 'notes'],
  stays: ['notes'],
  lodgings: ['notes'],
  stops: ['notes'],
  bookings: ['provider', 'confirmation_code', 'price_minor', 'starts_at', 'ends_at', 'details'],
  expenses: ['note', 'amount_minor'],
  settlements: ['amount_minor'],
  checklist_items: ['title'],
  wishlist_items: ['note'],
  journal_entries: ['text'],
  private_notes: ['text'],
}

const filled = ([, value]: [string, unknown]) => value != null && String(value).trim() !== ''

/** The values the user wrote, as `[column or details key, value]`: what is kept, and what the warning shows. */
export const writtenValues = (entry: OutboxEntry): [string, unknown][] =>
  (WRITTEN_COLUMNS[entry.table] ?? []).flatMap((column): [string, unknown][] => {
    const value = entry.data[column]
    if (column === 'details') return Object.entries((value ?? {}) as Record<string, unknown>).filter(filled)
    return filled([column, value]) ? [[column, value]] : []
  })

export const hasWritten = (entry: OutboxEntry) => writtenValues(entry).length > 0

function withoutFailures(entry: OutboxEntry): OutboxEntry {
  const { failures: _failures, quarantined: _quarantined, heldByRefusal: _held, refused: _refused, ...rest } = entry
  return rest
}

/**
 * Record a local write: applies it to the local row (optimistic) and queues it for the server.
 * Edits to one row coalesce into one entry that keeps the first `base_version`.
 * `data` is the changed columns (all editable columns for a create; places are create-only).
 * `undo` names the undo this write belongs to: its entries are pushed together, and a refusal takes
 * back exactly what it wrote.
 */
export async function enqueueChange(
  db: RumboDb,
  table: SyncTableName,
  id: string,
  data: Record<string, unknown>,
  options: { deleted?: boolean; undo?: string } = {},
): Promise<void> {
  const deleted = options.deleted ?? false
  const key = outboxKey(table, id)
  const outer = Dexie.currentTransaction
  await db.transaction('rw', [db.table(table), db.outbox, db.meta], async () => {
    await assertOwnData(db) // a form left open in a tab whose user signed out elsewhere
    const rows = db.table<SyncedRow, string>(table)
    const local = await rows.get(id)
    const existing = await db.outbox.get(key)

    if (existing && existing.base_version === null && deleted && existing.sent && !existing.refused && !existing.quarantined && !existing.failures) {
      // The create went out at least once, so the server may have it without us knowing: keep it queued (same rev, so an
      // answer of a push in flight still counts) and delete the row once the resend is answered.
      await db.outbox.put({ ...existing, deleteOnArrival: true, frees: uniqueTarget(table, existing.data) })
      await rows.delete(id)
      return
    }
    if (existing && existing.base_version === null && deleted) {
      // Not confirmed by the server yet: forget it. The create may be in flight (in any tab): the marker makes
      // the sync engine queue a delete follow-up when its result arrives.
      await db.setMeta(forgottenKey(existing), true)
      await db.outbox.delete(key)
      await rows.delete(id)
      return
    }
    // A new edit may fix what the server refused, so it releases a quarantined entry. Exception: a DELETE held
    // behind a predecessor that was refused (`after`) stays held, an unrelated edit must not tombstone rows
    // the refused step was meant to move first; only the user's explicit discard clears it. A held field update
    // is the user's own decision to push again; its `after` keeps only the predecessors still queued.
    const heldDelete = !!existing && isHeldDeletion(existing, deleted)
    const stillWaiting = existing?.after ? (await db.outbox.bulkGet(existing.after)).flatMap((e, i) => (e ? [existing.after![i]] : [])) : []
    // Another write of the same undo on this row; a user edit leaves the record as it is.
    const prior = existing?.undo
    const undo =
      options.undo && (!existing || prior?.group === options.undo)
        ? { group: options.undo, wrote: { ...prior?.wrote, ...data }, deleted: !!prior?.deleted || deleted }
        : prior
    const entry: OutboxEntry = existing
      ? {
          ...(heldDelete ? existing : withoutFailures(existing)),
          // A held delete keeps its original `after` (the marker that it was held behind a refused step, so later edits and reloads keep it held).
          after: heldDelete ? existing.after : stillWaiting.length > 0 ? stillWaiting : undefined,
          data: { ...existing.data, ...data },
          deleted: existing.deleted || deleted,
          rev: existing.rev + 1,
          // Written again after a delete that waited for the answer: the row is wanted again.
          ...(!deleted && existing.deleteOnArrival ? { deleteOnArrival: undefined, frees: undefined } : {}),
          ...(undo ? { undo } : {}),
        }
      : {
          key,
          table,
          id,
          uid: newEntryUid(),
          seq: nextSeq(),
          base_version: local ? local.version : null,
          deleted,
          data: { ...data },
          rev: 1,
          before: local ?? null,
          ...(undo ? { undo } : {}),
        }
    await db.outbox.put(entry)

    if (deleted) {
      if (local) await rows.put({ ...local, deleted_at: local.deleted_at ?? new Date().toISOString() })
    } else {
      // A refused create has no local row any more: rebuild it from what the entry kept.
      await rows.put({ version: 0, ...local, ...(existing?.refused ? existing.data : {}), ...data, id } as SyncedRow)
    }
  })
  // A listener starts async work (the sync engine's push). Inside a caller's transaction that work would
  // run in its zone and real IndexedDB commits the transaction early (PrematureCommitError), so wait for it.
  if (outer) outer.on('complete', notifyListeners)
  else notifyListeners()
}

function notifyListeners(): void {
  for (const listener of listeners) listener()
}
