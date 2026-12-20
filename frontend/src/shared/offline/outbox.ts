import Dexie from 'dexie'
import type { OutboxEntry, RumboDb, SyncedRow, SyncTableName } from './db'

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

/** A deletion held behind a refused earlier step: only an explicit discard clears it, later edits keep it held. */
export const isHeldDeletion = (entry: OutboxEntry, deleting = false) =>
  !!entry.quarantined && !!entry.after?.length && (entry.deleted || deleting)

export const outboxKey = (table: SyncTableName, id: string) => `${table}:${id}`

function withoutFailures(entry: OutboxEntry): OutboxEntry {
  const { failures: _failures, quarantined: _quarantined, ...rest } = entry
  return rest
}

/**
 * Record a local write: applies it to the local row (optimistic) and queues it for the server.
 * Edits to one row coalesce into one entry that keeps the first `base_version`.
 * `data` is the changed columns (all editable columns for a create; places are create-only).
 */
export async function enqueueChange(
  db: RumboDb,
  table: SyncTableName,
  id: string,
  data: Record<string, unknown>,
  options: { deleted?: boolean } = {},
): Promise<void> {
  const deleted = options.deleted ?? false
  const key = outboxKey(table, id)
  const outer = Dexie.currentTransaction
  await db.transaction('rw', [db.table(table), db.outbox], async () => {
    const rows = db.table<SyncedRow, string>(table)
    const local = await rows.get(id)
    const existing = await db.outbox.get(key)

    if (existing && existing.base_version === null && deleted) {
      // Not confirmed by the server yet: forget it. If the create was in flight, the sync
      // engine finds the entry gone when the result arrives and queues a delete follow-up.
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
    const entry: OutboxEntry = existing
      ? {
          ...(heldDelete ? existing : withoutFailures(existing)),
          // A held delete keeps its original `after` (the marker that it was held behind a refused step, so later edits and reloads keep it held).
          after: heldDelete ? existing.after : stillWaiting.length > 0 ? stillWaiting : undefined,
          data: { ...existing.data, ...data },
          deleted: existing.deleted || deleted,
          rev: existing.rev + 1,
        }
      : {
          key,
          table,
          id,
          seq: nextSeq(),
          base_version: local ? local.version : null,
          deleted,
          data: { ...data },
          rev: 1,
          before: local ?? null,
        }
    await db.outbox.put(entry)

    if (deleted) {
      if (local) await rows.put({ ...local, deleted_at: local.deleted_at ?? new Date().toISOString() })
    } else {
      await rows.put({ version: 0, ...local, ...data, id } as SyncedRow)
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
