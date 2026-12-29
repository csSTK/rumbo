import { deleteTripTiles } from '../../features/map/offlineTiles'
import { purgeTripPhotoThumbs } from './photoThumbs'
import { ApiError, apiFetch } from '../api/apiFetch'
import {
  SYNC_TABLES,
  type Membership,
  type OutboxEntry,
  type RumboDb,
  type SyncedRow,
  type SyncTableName,
} from './db'
import { reconcileStayAfterTheirs } from '../../features/trips/local'
import { dependsOnHeld, heldIds, isCreate } from './held'
import {
  forgottenKey,
  hasWritten,
  holdAfterDependents,
  isSameEntry,
  MAX_CHANGES,
  newEntryUid,
  nextSeq,
  onOutboxWrite,
  UNDO_REFUSALS,
  undoRefusedKey,
} from './outbox'
import { StaleStoreError, storeGuard, USER_KEY } from './userKey'
import { addSyncErrors, clearSyncErrors, setSyncBlocked, type SyncError } from './syncState'

/** Mirrors PLACES_PER_REQUEST in backend/src/rumbo/sync/tables.py: the server rejects place creates beyond this per push. */
const MAX_PLACE_CREATES = 50
const MAX_ENTRY_FAILURES = 3
/** The code of a row the server failed on (backend sync/service.py INTERNAL_ERROR). */
const INTERNAL_ERROR = 'internal_error'
const MAX_PUSH_ROUNDS = 8
const BACKOFF_BASE_MS = 1000
const BACKOFF_MAX_MS = 60_000
const CURSOR_KEY = 'cursor'
/** Trips whose rows must be fetched whole on the next pull (after a discarded change left them possibly stale). */
const REFETCH_KEY = 'refetch_trips'
const MAX_PULL_PAGES = 10_000
/** How long a run waits for another tab's run before it takes the lock over (that tab is probably frozen). */
const LOCK_WAIT_MS = 30_000

interface PullResponse {
  cursor: string
  /** More rows follow: request again with `after = next_page` (same `since` and `full_trips`). */
  has_more?: boolean
  next_page?: string | null
  memberships: Membership[]
  trips: SyncedRow[]
  days: SyncedRow[]
  stays?: SyncedRow[]
  lodgings?: SyncedRow[]
  day_absences?: SyncedRow[]
  stops: SyncedRow[]
  places: SyncedRow[]
  bookings?: SyncedRow[]
  expenses?: SyncedRow[]
  settlements?: SyncedRow[]
  checklist_items?: SyncedRow[]
  wishlist_items?: SyncedRow[]
  journal_entries?: SyncedRow[]
  private_notes?: SyncedRow[]
  transport_status?: SyncedRow[]
  route_legs: SyncedRow[]
}

interface ChangeResult {
  table: SyncTableName
  id: string
  status: 'applied' | 'conflict' | 'rejected' | 'retry'
  row?: SyncedRow | null
  code?: string | null
  message?: string | null
}

/** A day update that clears its lodging to keep that lodging's days consecutive (`OutboxEntry.releasesLodging`). */
const releasesLodging = (e: OutboxEntry) =>
  e.table === 'days' && !e.deleted && e.base_version !== null && e.releasesLodging !== undefined && e.data.lodging_id === null

/**
 * Releases pushed as `lodging_id` alone, the rest of the entry following in the next round: when it writes a
 * position, or a day create is pending. A position only converges after the inserts before it, and a stay's
 * nights (recounted when a day leaves it) only after the stay's new days exist.
 */
function deferredReleaseKeys(all: OutboxEntry[]): Set<string> {
  const newDays = all.some((e) => e.table === 'days' && isCreate(e))
  return new Set(
    all
      .filter((e) => releasesLodging(e) && Object.keys(e.data).some((k) => k !== 'lodging_id') && (newDays || 'position' in e.data))
      .map((e) => e.key),
  )
}

/**
 * Within days, stays, checklist items and wishlist items the server places each row at its `position` and shifts the others, so a
 * batch only converges when it is applied in a fixed order: deletes (they close gaps), then
 * changes without a position, then position writes ascending (each lands after the final prefix).
 */
function positionRank(e: OutboxEntry): number {
  // Lodging releases go ahead of every other day change except deletes, so no insert or move meets a lodging still on the freed days.
  if (releasesLodging(e)) return -1.5
  if (e.table !== 'days' && e.table !== 'stays' && e.table !== 'checklist_items' && e.table !== 'wishlist_items') return 0
  if (e.deleted) return -2
  return typeof e.data.position === 'number' ? e.data.position : -1
}

/**
 * Table order of a push: SYNC_TABLES, except a stay or lodging delete goes after the days. The server
 * detaches the row's live days (and bumps their version), so the client's own day changes (deletes,
 * `stay_id`/`lodging_id: null`) must land first or they would conflict on the old base version.
 * A lodging create goes before the days that point at it (it is ahead of `days` in SYNC_TABLES).
 * The server itself applies one push in table order (stays, lodgings, days, stops, ...), so this order only decides
 * between pushes (chunks and rounds); what must wait for another table is held with `OutboxEntry.after`.
 */
function tableRank(e: OutboxEntry): number {
  const table = (e.table === 'stays' || e.table === 'lodgings') && e.deleted ? 'days' : e.table
  return SYNC_TABLES.indexOf(table) + (table !== e.table ? 0.5 : 0)
}

/** Columns our own push order moves on the server (neighbour resequencing, a stop leaving clears the overnight stop, version bumps). */
const OWN_EFFECTS = new Set(['version', 'updated_at', 'position'])

/**
 * True when the server row differs from the row we based the change on only in columns our own pushes explain: nobody else edited it.
 * overnight_stop_id counts as ours only when the entry does not write it itself (an undo restoring it must see a foreign change).
 */
function onlyOurOwnChanges(before: SyncedRow | null | undefined, server: SyncedRow, written: Record<string, unknown>): boolean {
  if (!before) return false
  return [...new Set([...Object.keys(before), ...Object.keys(server)])].every(
    (k) => OWN_EFFECTS.has(k) || (k === 'overnight_stop_id' && !(k in written)) || JSON.stringify(before[k] ?? null) === JSON.stringify(server[k] ?? null),
  )
}

/**
 * `ok`: in sync; `retry`: network/server trouble, retry scheduled; `stopped`: signed out, no retry;
 * `blocked`: the server keeps answering 403, no automatic retry (the banner offers one).
 */
export type SyncOutcome = 'ok' | 'retry' | 'stopped' | 'blocked'

export interface SyncEngine {
  /** Push local changes, then pull. Concurrent calls share one run (a second pass follows). */
  syncNow(): Promise<SyncOutcome>
  /** Wall-clock time (ms) the last run that ended 'ok' finished, or null before the first one since page load. */
  lastCompletedAt(): number | null
  /** Start syncing: now, on every local write, on `online`, and with backoff after failures. */
  start(): void
  /** Stops syncing and waits for the run in flight, so nothing writes after it resolves. */
  stop(): Promise<void>
  /** Resolve a conflicted outbox entry (when `expectedRev` is given, only if the entry was not edited since): `mine` re-pushes over the server's version, `theirs` keeps the server row. */
  resolveConflict(key: string, choice: 'mine' | 'theirs', expectedRev?: number): Promise<void>
  /** Drop a quarantined change (and the entries held behind it) and restore the local rows from before the edits. */
  discardChange(key: string): Promise<void>
}

/** POST /api/sync. 409 carries the normal per-row results, so it is not an error here. */
async function postChanges(
  entries: OutboxEntry[],
  deferredBookings: ReadonlySet<string>,
  deferredOvernight: ReadonlySet<string>,
  deferredRelease: ReadonlySet<string>,
): Promise<ChangeResult[]> {
  const changes = entries.map((e) => ({
    table: e.table,
    id: e.id,
    base_version: e.base_version,
    deleted: e.deleted,
    data: deferredRelease.has(e.key)
      ? { lodging_id: null }
      : withoutDeferredOvernight(e, deferredOvernight, withoutDeferredBooking(e, deferredBookings)),
  }))
  let results: ChangeResult[] | undefined
  try {
    const body = await apiFetch<{ results?: ChangeResult[] }>('/sync', {
      method: 'POST',
      body: JSON.stringify({ changes }),
    })
    results = body.results
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 409) throw error
    results = (error.body as { results?: ChangeResult[] } | null)?.results
  }
  if (results?.length === entries.length) return results
  throw new Error('Sync push failed')
}

/**
 * Bookings sort after days, so a lodging created or updated in the same push as its (never synced)
 * booking would be rejected: such a lodging is pushed without `booking_id` (its other fields go along), and applyResults queues the link
 * as an update once the booking exists (same follow-up idea as a day's overnight stop).
 */
function withoutDeferredBooking(e: OutboxEntry, deferred: ReadonlySet<string>): Record<string, unknown> {
  const booking = e.data.booking_id
  if (e.table !== 'lodgings' || e.deleted || typeof booking !== 'string' || !deferred.has(booking))
    return e.data
  const { booking_id: _later, ...rest } = e.data
  return rest
}

/**
 * Stops sort after days, so a day update that points at a stop created in the same push would be
 * rejected ("must be a stop of this day"). `deferredOvernightKeys` returns the keys of such day entries:
 * they are pushed without `overnight_stop_id` (an entry with nothing else left waits for the next round,
 * see `holdsOnlyOvernight`) and applyResults queues the link as an update once the stop exists.
 */
function deferredOvernightKeys(all: OutboxEntry[]): Set<string> {
  const newStops = new Set(all.filter((e) => e.table === 'stops' && isCreate(e) && !e.refused).map((e) => e.id))
  const keys = new Set<string>()
  for (const e of all) {
    const wanted = e.data.overnight_stop_id
    if (e.table === 'days' && !e.deleted && e.base_version !== null && typeof wanted === 'string' && newStops.has(wanted))
      keys.add(e.key)
  }
  return keys
}

function withoutDeferredOvernight(
  e: OutboxEntry,
  deferred: ReadonlySet<string>,
  data: Record<string, unknown>,
): Record<string, unknown> {
  if (!deferred.has(e.key)) return data
  const { overnight_stop_id: _later, ...rest } = data
  return rest
}

/** A day entry whose only change is the deferred overnight stop: nothing to send before the stop exists. */
const holdsOnlyOvernight = (e: OutboxEntry, deferred: ReadonlySet<string>) =>
  deferred.has(e.key) && Object.keys(e.data).every((k) => k === 'overnight_stop_id')

/** A 4xx other than auth/timeout/rate-limit, or a plain 500: the server refuses or chokes on this
 *  payload, so find the entry behind it. 502/503/504 and the proxy's 52x are outages of the whole request, counted against nobody. */
function isEntryFailure(error: unknown): error is ApiError {
  return (
    error instanceof ApiError &&
    (error.status === 500 || (error.status >= 400 && error.status < 500 && ![401, 403, 408, 429].includes(error.status)))
  )
}

const isPlaceCreate = (e: OutboxEntry) => e.table === 'places' && e.base_version === null && !e.deleted

/**
 * The entries that must go out together: those of one undo (the server applies or refuses it as a whole),
 * placed where the last of them sorts; every other entry is alone.
 */
function pushUnits(pending: OutboxEntry[]): OutboxEntry[][] {
  const last = new Map(pending.flatMap((e, i) => (e.undo ? [[e.undo.group, i] as const] : [])))
  const undos = new Map<string, OutboxEntry[]>()
  const units: OutboxEntry[][] = []
  for (const [i, entry] of pending.entries()) {
    if (!entry.undo) {
      units.push([entry])
      continue
    }
    const unit = undos.get(entry.undo.group) ?? []
    unit.push(entry)
    undos.set(entry.undo.group, unit)
    if (last.get(entry.undo.group) === i) units.push(unit)
  }
  return units
}

/**
 * Splits the sorted entries into pushes of at most MAX_CHANGES, with at most MAX_PLACE_CREATES new places each, never
 * through an undo (an undo over MAX_CHANGES is not offered). Order is otherwise kept, so places still go before the
 * rows that use them.
 */
function chunkPending(pending: OutboxEntry[]): OutboxEntry[][] {
  const chunks: OutboxEntry[][] = []
  let current: OutboxEntry[] = []
  let places = 0
  for (const unit of pushUnits(pending)) {
    const creates = unit.filter(isPlaceCreate).length
    if (current.length > 0 && (current.length + unit.length > MAX_CHANGES || places + creates > MAX_PLACE_CREATES)) {
      chunks.push(current)
      current = []
      places = 0
    }
    current.push(...unit)
    places += creates
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

/**
 * One run at a time across the tabs sharing this database (Web Locks; a closed tab releases its lock).
 * A holder that does not finish in LOCK_WAIT_MS is stolen from, and without usable Web Locks the run goes
 * ahead unlocked: the lock only saves duplicate pushes, `applyResults` stays safe without it.
 */
async function runExclusive(name: string, task: () => Promise<SyncOutcome>, cancel: AbortSignal): Promise<SyncOutcome> {
  const locks = (navigator as { locks?: LockManager }).locks
  if (!locks) return task()
  let started: Promise<SyncOutcome> | undefined
  const wait = new AbortController()
  const abort = () => wait.abort()
  const timer = setTimeout(abort, LOCK_WAIT_MS)
  cancel.addEventListener('abort', abort)
  const granted = () => {
    clearTimeout(timer)
    cancel.removeEventListener('abort', abort)
    started = task()
    return started
  }
  try {
    return await locks.request(name, { signal: wait.signal }, granted)
  } catch {
    // The task is already running (its lock was stolen): its result still counts, never run it twice.
    if (started) return started
    if (cancel.aborted) return 'stopped'
    if (!wait.signal.aborted) return task() // the browser refuses the lock
    try {
      return await locks.request(name, { steal: true }, granted)
    } catch {
      return started ?? task()
    }
  } finally {
    clearTimeout(timer)
    cancel.removeEventListener('abort', abort)
  }
}

export function createSyncEngine(db: RumboDb): SyncEngine {
  let running: Promise<SyncOutcome> | null = null
  let again = false
  let completedAt: number | null = null
  let started = false
  let attempt = 0
  /** Set by `applyResults` when the server failed on a row that is not quarantined yet. */
  let retryRows = false
  /** Ids of creates the server asked to retry in this push; what points at them waits for the next one. */
  const retriedIds = new Set<string>()
  let timer: ReturnType<typeof setTimeout> | null = null
  let detach: (() => void) | null = null
  /** Aborted by stop(), so a run still waiting for another tab's lock ends at once. */
  let lockWait = new AbortController()
  /** Resolves once start() has noted whose data this tab syncs. */
  let bound: Promise<void> = Promise.resolve()
  /** Set per run: throws once a wipe or user switch (in any tab) made the run's data stale. */
  let assertFresh: () => Promise<void> = async () => undefined

  // ---- push -------------------------------------------------------------------------------

  /**
   * The server refused an undo: every entry of it gives back what the undo wrote and the rows return to how they
   * were. What the user changed afterwards stays queued on the base it had; an edit of a row the undo recreated has
   * no row to go to and is reported in `errors`. Call inside a transaction. Returns true when edits stay queued.
   */
  async function revertUndo(group: string, errors: SyncError[]): Promise<boolean> {
    let kept = false
    const restored: SyncedRow[] = [] // stops the undo had moved or deleted
    for (const entry of (await db.outbox.toArray()).filter((e) => e.undo?.group === group)) {
      const { undo, conflict: _conflict, failures: _failures, ...rest } = entry
      const { wrote, deleted } = undo!
      const mine = Object.fromEntries(
        Object.entries(entry.data).filter(([k, v]) => k !== 'undo_with' && !(k in wrote && JSON.stringify(wrote[k]) === JSON.stringify(v))),
      )
      const userDeleted = entry.deleted && !deleted
      const edited = userDeleted || Object.keys(mine).length > 0
      const rows = db.table<SyncedRow, string>(entry.table)
      const before = entry.before
      if (entry.base_version === null || !edited) {
        await db.outbox.delete(entry.key)
        await holdAfterDependents(db, entry.key)
        if (before) await rows.put(before)
        else if (entry.base_version === null) await rows.delete(entry.id)
        if (entry.base_version === null && edited) errors.push({ table: entry.table, id: entry.id, code: 'undo_edit_lost' })
      } else {
        kept = true
        const local = await rows.get(entry.id)
        await db.outbox.put({ ...rest, data: mine, deleted: userDeleted, rev: entry.rev + 1 })
        const gone = userDeleted ? { deleted_at: local?.deleted_at ?? new Date().toISOString() } : {}
        if (before) await rows.put({ ...before, ...mine, ...gone })
      }
      const moved = userDeleted || 'day_id' in mine || 'position' in mine
      if (entry.table === 'stops' && before && !before.deleted_at && !moved) restored.push(before)
    }
    await reseatStops(restored)
    return kept
  }

  /**
   * A refused undo closed or shifted stop positions optimistically, and the pull never touches rows whose
   * version did not change: put the restored stops back at their old positions, the others around them.
   */
  async function reseatStops(restored: SyncedRow[]): Promise<void> {
    for (const dayId of new Set(restored.map((s) => s.day_id as string))) {
      const back = restored.filter((s) => s.day_id === dayId).sort((a, b) => (a.position as number) - (b.position as number))
      const ids = new Set(back.map((s) => s.id))
      const order = (await db.stops.where('day_id').equals(dayId).toArray())
        .filter((s) => !s.deleted_at && !ids.has(s.id))
        .sort((a, b) => (a.position as number) - (b.position as number))
      for (const stop of back) order.splice(stop.position as number, 0, stop)
      for (const [i, stop] of order.entries()) if (stop.position !== i) await db.stops.update(stop.id, { position: i })
    }
  }

  /** Applies per-row results. Returns true when follow-up entries were queued. */
  async function applyResults(
    entries: OutboxEntry[],
    results: ChangeResult[],
    deferredOvernight: ReadonlySet<string>,
    deferredRelease: ReadonlySet<string>,
  ): Promise<boolean> {
    const errors: SyncError[] = []
    let followUps = false
    // Ids of rows the server failed on in this answer: what points at them was refused only because of that.
    const failedIds = new Set<string>()
    await db.transaction('rw', [...db.tables], async () => {
      await assertFresh()
      const refusedUndos = new Set<string>()
      for (const [i, entry] of entries.entries()) {
        const result = results[i]
        if (result.table !== entry.table || result.id !== entry.id) continue
        const current = await db.outbox.get(entry.key)
        const rows = db.table<SyncedRow, string>(entry.table)
        if (!current) {
          // Gone usually means another tab got the answer first: nothing to do. Only a create the user deleted
          // while it was in flight (the marker, or a local tombstone) still has to be deleted on the server.
          const created = result.status === 'applied' && entry.base_version === null && result.row
          if (
            created &&
            !result.row!.deleted_at &&
            entry.deleted === false &&
            ((await db.getMeta(forgottenKey(entry))) || (await rows.get(entry.id))?.deleted_at)
          ) {
            await db.meta.delete(forgottenKey(entry))
            await db.outbox.put({
              key: entry.key,
              uid: newEntryUid(),
              seq: nextSeq(),
              table: entry.table,
              id: entry.id,
              base_version: result.row!.version,
              deleted: true,
              data: {},
              rev: 1,
              before: null,
            })
            followUps = true
          }
          continue
        }
        if (!isSameEntry(current, entry)) {
          // A later entry for the row, which this push did not send: leave it alone. Only a create made again
          // after the sent one was deleted or acknowledged has to move onto the row the server now has.
          if (result.status === 'applied' && result.row && current.base_version === null) {
            await db.outbox.put({ ...current, base_version: result.row.version, before: result.row })
            followUps = true
          }
          continue
        }
        if (result.status === 'retry') {
          // A temporary state of the server (no exchange rate yet, a 5xx or 429 inside the change): a known wait, not
          // a failure. Keep the entry and its local row, uncounted, hold what points at it and retry with backoff.
          failedIds.add(entry.id)
          retriedIds.add(entry.id)
          retryRows = true
          continue
        }
        if (result.status === 'rejected' && dependsOnHeld(entry, failedIds)) {
          failedIds.add(entry.id)
          retryRows = true // answered only because its parent failed: leave it queued and send it again
          continue
        }
        if (result.status === 'rejected' && result.code === INTERNAL_ERROR) {
          failedIds.add(entry.id)
          // The server failed on this change alone: not a refusal, so keep the entry and count it. The
          // third failure quarantines it (with Discard); until then the run is retried with backoff.
          if (current.rev === entry.rev) {
            const failures = (current.failures ?? 0) + 1
            const quarantined = failures >= MAX_ENTRY_FAILURES
            await db.outbox.put({ ...current, failures, ...(quarantined ? { quarantined: true, heldByRefusal: false } : {}) })
            if (!quarantined) retryRows = true
          } else followUps = true // edited meanwhile: the next push starts over
          continue
        }
        if (result.status === 'rejected' && entry.undo && UNDO_REFUSALS.includes(result.code ?? '')) {
          if (entry.data.undo_with) await db.setMeta(undoRefusedKey(entry.key), true)
          errors.push({ table: entry.table, id: entry.id, code: result.code! })
          refusedUndos.add(entry.undo.group)
          continue
        }
        const unchanged = current.rev === entry.rev
        // Rebased by another tab's answer while this push was in flight: a conflict against the old base says nothing.
        if (result.status === 'conflict' && current.base_version !== entry.base_version) {
          followUps = true
          continue
        }

        if (result.status === 'applied' && result.row) {
          const server = result.row
          if (!unchanged) {
            // Edited again while the push was in flight: keep the newer edit on the new base. A late answer
            // (another tab was faster) must not move it back to an older one.
            if (current.base_version !== null && current.base_version >= server.version) continue
            await db.outbox.put({ ...current, undo: undefined, conflict: undefined, base_version: server.version, before: server })
            const local = await rows.get(entry.id)
            if (local) await rows.put({ ...local, version: server.version })
            continue
          }
          await db.outbox.delete(entry.key)
          const wanted = entry.data.overnight_stop_id
          if (deferredRelease.has(entry.key)) {
            // Only the lodging went out (see deferredReleaseKeys): queue the rest. Our inserts may move the day first.
            const { lodging_id: _sent, ...rest } = entry.data
            await rows.put({ ...server, ...rest })
            await db.outbox.put({
              key: entry.key,
              uid: newEntryUid(),
              seq: nextSeq(),
              table: 'days',
              id: entry.id,
              base_version: server.version,
              deleted: false,
              data: rest,
              rev: 1,
              before: server,
              rebaseOnConflict: true,
            })
            followUps = true
          } else if (
            entry.table === 'days' &&
            (entry.base_version === null || deferredOvernight.has(entry.key)) &&
            !entry.deleted &&
            typeof wanted === 'string' &&
            server.overnight_stop_id !== wanted
          ) {
            // The server creates a day before its stops, so it dropped the overnight stop (or we held it back, see deferredOvernightKeys).
            await rows.put({ ...server, overnight_stop_id: wanted })
            await db.outbox.put({
              key: entry.key,
              uid: newEntryUid(),
              seq: nextSeq(),
              table: 'days',
              id: entry.id,
              base_version: server.version,
              deleted: false,
              data: { overnight_stop_id: wanted },
              rev: 1,
            })
            followUps = true
          } else if (
            entry.table === 'lodgings' &&
            !entry.deleted &&
            typeof entry.data.booking_id === 'string' &&
            server.booking_id !== entry.data.booking_id
          ) {
            // Pushed without its booking (see withoutDeferredBooking): link it in the next round.
            const booking_id = entry.data.booking_id
            await rows.put({ ...server, booking_id })
            await db.outbox.put({
              key: entry.key,
              uid: newEntryUid(),
              seq: nextSeq(),
              table: 'lodgings',
              id: entry.id,
              base_version: server.version,
              deleted: false,
              data: { booking_id },
              rev: 1,
              before: server,
            })
            followUps = true
          } else {
            await rows.put(server)
          }
        } else if (result.status === 'conflict') {
          if (entry.rebaseOnConflict && unchanged && result.row && !result.row.deleted_at && onlyOurOwnChanges(entry.before, result.row, entry.data)) {
            // Our own earlier change moved the server version (see rebaseOnConflict): push again on it.
            await db.outbox.put({ ...current, rebaseOnConflict: false, base_version: result.row.version })
            followUps = true
          } else await db.outbox.put({ ...current, undo: undefined, conflict: { row: result.row ?? null } })
        } else {
          if (unchanged) await db.outbox.delete(entry.key)
          // Gone from the outbox: the entries ordered behind it must not run without it. An entry edited during the push stays queued and keeps them waiting.
          if (unchanged) await holdAfterDependents(db, entry.key)
          const before = current.before
          // What the user wrote in a create the server refused stays on the device until they discard it.
          // Not an undo's rows, nor a second expense for a booking (made from the booking, which keeps its own).
          if (entry.base_version === null && !entry.deleted && !entry.undo && result.code !== 'booking_expense_exists' && hasWritten(current)) {
            if (unchanged) {
              await db.outbox.put({ ...current, quarantined: true, heldByRefusal: false, refused: { code: result.code ?? 'rejected' } })
              await rows.delete(entry.id)
            } else followUps = true // edited meanwhile: the next push judges the newer version
            continue
          }
          if (unchanged || entry.base_version === null) {
            if (before) await rows.put(before)
            else await rows.delete(entry.id)
          }
          const refusedTrip = entry.data.trip_id
          if (entry.table === 'expenses' && result.code === 'booking_expense_exists' && typeof refusedTrip === 'string') {
            // Another member already booked this booking's expense: fetch the trip whole so it shows 'In budget'.
            const pending = (await db.getMeta<string[]>(REFETCH_KEY)) ?? []
            await db.setMeta(REFETCH_KEY, [...new Set([...pending, refusedTrip])])
          }
          errors.push({
            table: entry.table,
            id: entry.id,
            code: result.code ?? 'rejected',
            message: result.message ?? undefined,
            ...(entry.table === 'expenses' && result.code === 'booking_expense_exists' && typeof entry.data.booking_id === 'string' && typeof refusedTrip === 'string'
              ? { bookingId: entry.data.booking_id, tripId: refusedTrip }
              : {}),
          })
        }
      }
      for (const group of refusedUndos) followUps = (await revertUndo(group, errors)) || followUps
    })
    addSyncErrors(errors)
    return followUps
  }

  /** Pushes everything pending (outside conflicts). Returns true if a further round is needed. */
  async function push(): Promise<boolean> {
    const all = await db.outbox.toArray()
    const held = heldIds(all)
    const deferred = new Set(all.filter((e) => e.table === 'bookings' && isCreate(e) && !e.refused).map((e) => e.id))
    const overnight = deferredOvernightKeys(all)
    const release = deferredReleaseKeys(all)
    const keys = new Set(all.map((e) => e.key))
    const waiting = new Set(all.filter((e) => e.after?.some((k) => keys.has(k))).map((e) => e.key))
    // An undo with one entry in conflict or on hold waits as a whole.
    const stuck = new Set(all.flatMap((e) => (e.undo && (e.conflict || e.quarantined || held.has(e.id)) ? [e.undo.group] : [])))
    const sendable = (e: OutboxEntry) =>
      !e.conflict && !e.quarantined && !held.has(e.id) && !waiting.has(e.key) && !(e.undo && stuck.has(e.undo.group))
    const pending = all
      .filter((e) => sendable(e) && !holdsOnlyOvernight(e, overnight))
      .sort(
        (a, b) =>
          tableRank(a) - tableRank(b) ||
          positionRank(a) - positionRank(b) ||
          // Among lodging releases the farthest day first: each step leaves the lodging in one piece.
          (b.releasesLodging ?? 0) - (a.releasesLodging ?? 0) ||
          (a.seq ?? 0) - (b.seq ?? 0),
      )
    // A held-back overnight, or an entry waiting for others (`after`), needs another round once something was pushed.
    let followUps = pending.length < all.filter(sendable).length || (waiting.size > 0 && pending.length > 0)
    let failure: ApiError | null = null
    // Ids of creates that failed for now (not quarantined): what points at them waits for the retry, uncounted.
    const waitingFor = new Set<string>()
    // 5xx answers of single units, counted after all chunks: several of them and no other answer is an outage.
    const serverFailed: { unit: OutboxEntry[]; error: ApiError }[] = []
    let answered = false
    const countFailure = async (unit: OutboxEntry[], error: ApiError): Promise<void> => {
      for (const entry of unit) {
        await recordFailure(entry)
        const quarantined = (await db.outbox.get(entry.key))?.quarantined
        if (!quarantined) failure = error
        else if (isCreate(entry)) held.add(entry.id)
      }
    }
    retryRows = false
    retriedIds.clear()
    for (const planned of chunkPending(pending)) {
      // An earlier chunk may have quarantined a parent: its dependents must not be posted (and rolled back).
      const chunk = pushUnits(planned)
        .filter((unit) => !unit.some((e) => held.has(e.id) || dependsOnHeld(e, held)))
        .filter((unit) => !unit.some((e) => dependsOnHeld(e, waitingFor) || dependsOnHeld(e, retriedIds)))
        .flat()
      if (chunk.length === 0) continue
      await assertFresh()
      try {
        const results = await postChanges(chunk, deferred, overnight, release)
        followUps = (await applyResults(chunk, results, overnight, release)) || followUps
        answered = true
      } catch (error) {
        if (!isEntryFailure(error)) throw error
        // A 4xx or 500 on the whole push: find the entry behind it by pushing them one by one (an undo stays together).
        const units = pushUnits(chunk)
        for (const unit of units) {
          // A parent quarantined a moment ago (its day, say): hold these with it, no failure counted.
          const dependents = unit.filter((e) => dependsOnHeld(e, held))
          if (dependents.length > 0) {
            for (const e of dependents) held.add(e.id)
            continue
          }
          if (unit.some((e) => dependsOnHeld(e, waitingFor))) continue // its parent failed for now; see waitingFor
          try {
            followUps = (await applyResults(unit, await postChanges(unit, deferred, overnight, release), overnight, release)) || followUps
            answered = true
          } catch (single) {
            if (!isEntryFailure(single)) throw single
            if (single.status >= 500) {
              // Counted after the loop: when several units got a 5xx and none answered otherwise, the server is down.
              serverFailed.push({ unit, error: single })
              for (const e of unit) waitingFor.add(e.id)
            } else {
              answered = true
              await countFailure(unit, single)
            }
          }
        }
      }
    }
    const outage = serverFailed.length > 1 && !answered
    for (const { unit, error } of serverFailed) {
      if (outage) failure = error
      else await countFailure(unit, error)
    }
    // Entries that failed but are not quarantined yet: retry with backoff so they can be counted.
    if (!failure && retryRows) failure = new ApiError(500, { code: INTERNAL_ERROR, message: 'The server failed on a change' })
    if (failure) throw failure
    return followUps
  }

  /** Counts a 4xx against one entry; the 3rd quarantines it (the warning reads it from the outbox, so it survives a reload). */
  async function recordFailure(entry: OutboxEntry): Promise<void> {
    await db.transaction('rw', db.outbox, async () => {
      const current = await db.outbox.get(entry.key)
      if (!current || !isSameEntry(current, entry) || current.rev !== entry.rev) return // edited meanwhile: start over
      const failures = (current.failures ?? 0) + 1
      const quarantined = failures >= MAX_ENTRY_FAILURES
      await db.outbox.put({ ...current, failures, ...(quarantined ? { quarantined: true, heldByRefusal: false } : {}) })
    })
  }

  // ---- pull -------------------------------------------------------------------------------

  function pullUrl(cursor: string | undefined, fullTrips: string[], after?: string): string {
    const params = new URLSearchParams()
    if (cursor) params.set('since', cursor)
    for (const id of fullTrips) params.append('full_trips', id)
    if (after) params.set('after', after)
    const query = params.toString()
    return query ? `/sync?${query}` : '/sync'
  }

  async function applyPull(responses: PullResponse[], cursor: string): Promise<void> {
    const memberships = responses[responses.length - 1].memberships
    const leaving = new Set<string>()
    await db.transaction('rw', [...db.tables], async () => {
      await assertFresh()
      const pending = new Set((await db.outbox.toArray()).map((e) => e.key))
      for (const response of responses) {
        for (const table of SYNC_TABLES) {
          const rows = db.table<SyncedRow, string>(table)
          for (const row of response[table] ?? []) {
            if (pending.has(`${table}:${row.id}`)) continue // a local edit is waiting; push decides
            const existing = await rows.get(row.id)
            if (existing && existing.version >= row.version) continue
            await rows.put(row)
          }
        }
      }
      // A trip created here is not in the server's memberships until its create is pushed.
      const createdTrips = new Set(
        (await db.outbox.toArray()).filter((e) => e.table === 'trips' && e.base_version === null && !e.refused).map((e) => e.id),
      )
      const keep = (await db.memberships.bulkGet([...createdTrips])).filter(
        (m): m is Membership => m !== undefined && !memberships.some((s) => s.trip_id === m.trip_id),
      )
      await db.memberships.clear()
      await db.memberships.bulkPut([...memberships, ...keep])

      const allowed = new Set(memberships.map((m) => m.trip_id))
      // Trips with a pending create (their own, or a child's) are not in memberships yet.
      // A kept refused create is only its text: it must not keep a trip I have lost on the device.
      const created = (await db.outbox.toArray()).filter((e) => e.base_version === null && !e.refused)
      for (const e of created) {
        if (e.table === 'trips') allowed.add(e.id)
        else if (e.table === 'days' && typeof e.data.trip_id === 'string') allowed.add(e.data.trip_id)
        else if ((e.table === 'stays' || e.table === 'lodgings' || e.table === 'bookings' || e.table === 'expenses' || e.table === 'settlements' || e.table === 'checklist_items' || e.table === 'wishlist_items' || e.table === 'private_notes' || e.table === 'day_absences') && typeof e.data.trip_id === 'string')
          allowed.add(e.data.trip_id)
        else if ((e.table === 'stops' || e.table === 'journal_entries') && typeof e.data.day_id === 'string') {
          const day = await db.days.get(e.data.day_id)
          if (typeof day?.trip_id === 'string') allowed.add(day.trip_id)
        }
      }
      const goneTrips = (await db.trips.toCollection().primaryKeys()).filter((id) => !allowed.has(id))
      if (goneTrips.length > 0) {
        const dayIds = await db.days.where('trip_id').anyOf(goneTrips).primaryKeys()
        const stopIds = await db.stops.where('day_id').anyOf(dayIds).primaryKeys()
        const journalIds = await db.journal_entries.where('day_id').anyOf(dayIds).primaryKeys()
        const legIds = await db.route_legs.where('trip_id').anyOf(goneTrips).primaryKeys()
        const bookingIds = await db.bookings.where('trip_id').anyOf(goneTrips).primaryKeys()
        const expenseIds = await db.expenses.where('trip_id').anyOf(goneTrips).primaryKeys()
        const settlementIds = await db.settlements.where('trip_id').anyOf(goneTrips).primaryKeys()
        const checklistIds = await db.checklist_items.where('trip_id').anyOf(goneTrips).primaryKeys()
        const wishlistIds = await db.wishlist_items.where('trip_id').anyOf(goneTrips).primaryKeys()
        const noteIds = await db.private_notes.where('trip_id').anyOf(goneTrips).primaryKeys()
        const stayIds = await db.stays.where('trip_id').anyOf(goneTrips).primaryKeys()
        const lodgingIds = await db.lodgings.where('trip_id').anyOf(goneTrips).primaryKeys()
        const absenceIds = await db.day_absences.where('trip_id').anyOf(goneTrips).primaryKeys()
        const statusIds = await db.transport_status.where('trip_id').anyOf(goneTrips).primaryKeys()
        for (const id of goneTrips) leaving.add(id)
        await db.trips.bulkDelete(goneTrips)
        await db.days.bulkDelete(dayIds)
        await db.stops.bulkDelete(stopIds)
        await db.journal_entries.bulkDelete(journalIds)
        await db.route_legs.bulkDelete(legIds)
        await db.bookings.bulkDelete(bookingIds)
        await db.expenses.bulkDelete(expenseIds)
        await db.settlements.bulkDelete(settlementIds)
        await db.checklist_items.bulkDelete(checklistIds)
        await db.wishlist_items.bulkDelete(wishlistIds)
        await db.private_notes.bulkDelete(noteIds)
        await db.stays.bulkDelete(stayIds)
        await db.lodgings.bulkDelete(lodgingIds)
        await db.day_absences.bulkDelete(absenceIds)
        await db.meta.bulkDelete(goneTrips.flatMap((id) => [`members:${id}`, `invite-links:${id}`]))
        await db.transport_status.bulkDelete(statusIds)
        const gone = new Set<string>([
          ...goneTrips.map((id) => `trips:${id}`),
          ...dayIds.map((id) => `days:${id}`),
          ...stopIds.map((id) => `stops:${id}`),
          ...journalIds.map((id) => `journal_entries:${id}`),
          ...legIds.map((id) => `route_legs:${id}`),
          ...bookingIds.map((id) => `bookings:${id}`),
          ...expenseIds.map((id) => `expenses:${id}`),
          ...settlementIds.map((id) => `settlements:${id}`),
          ...checklistIds.map((id) => `checklist_items:${id}`),
          ...wishlistIds.map((id) => `wishlist_items:${id}`),
          ...noteIds.map((id) => `private_notes:${id}`),
          ...stayIds.map((id) => `stays:${id}`),
          ...lodgingIds.map((id) => `lodgings:${id}`),
          ...absenceIds.map((id) => `day_absences:${id}`),
        ])
        await db.outbox.bulkDelete([...gone].filter((k) => pending.has(k)))
      }
      await db.setMeta(CURSOR_KEY, cursor)
    })
    // Outside the transaction (Cache Storage is not part of it): free the tiles of trips that left.
    for (const response of responses) {
      for (const trip of response.trips) if (trip.deleted_at) leaving.add(trip.id)
    }
    await Promise.all(
      [...leaving].flatMap((id) => [
        deleteTripTiles(id).catch(() => undefined),
        purgeTripPhotoThumbs(id).catch(() => undefined),
      ]),
    )
  }

  /** All pages of one pull (same since and full_trips); nothing is stored until every page arrived. */
  async function fetchPages(cursor: string | undefined, fullTrips: string[]): Promise<PullResponse[]> {
    const pages: PullResponse[] = []
    let after: string | undefined
    for (let i = 0; i < MAX_PULL_PAGES; i += 1) {
      const page = await apiFetch<PullResponse>(pullUrl(cursor, fullTrips, after))
      pages.push(page)
      if (!page.has_more) return pages
      if (!page.next_page) throw new Error('sync pull: has_more without next_page')
      after = page.next_page
    }
    throw new Error('sync pull: too many pages')
  }

  async function pull(): Promise<void> {
    const cursor = await db.getMeta<string>(CURSOR_KEY)
    const refetch = (await db.getMeta<string[]>(REFETCH_KEY)) ?? []
    const responses = await fetchPages(cursor, [])
    const first = responses[0]
    if (cursor && refetch.length > 0) responses.push(...(await fetchPages(cursor, refetch)))
    if (cursor) {
      // Trips we just gained access to: the cursor only covers changes, so fetch them whole.
      const known = new Set(await db.trips.toCollection().primaryKeys())
      const fresh = first.memberships.map((m) => m.trip_id).filter((id) => !known.has(id))
      if (fresh.length > 0) responses.push(...(await fetchPages(cursor, fresh)))
    }
    // Keep the first cursor: the follow-up request may be newer, but its rows are all applied.
    await applyPull(responses, first.cursor)
    if (refetch.length > 0) {
      // A discard during the pull may have queued more trips: re-read and drop only the fetched ones.
      await db.transaction('rw', db.meta, async () => {
        await assertFresh()
        const fetched = new Set(refetch)
        const current = (await db.getMeta<string[]>(REFETCH_KEY)) ?? []
        await db.setMeta(REFETCH_KEY, current.filter((id) => !fetched.has(id)))
      })
    }
  }

  // ---- run loop ---------------------------------------------------------------------------

  async function attemptOnce(): Promise<void> {
    let entryFailure: ApiError | null = null
    try {
      for (let round = 0; round < MAX_PUSH_ROUNDS; round += 1) {
        if (!(await push())) break
      }
    } catch (error) {
      // A per-entry 4xx must not hold back what others changed: pull anyway, then still retry.
      if (!isEntryFailure(error)) throw error
      entryFailure = error
    }
    await pull()
    if (entryFailure) throw entryFailure
  }

  const isForbidden = (error: unknown) => error instanceof ApiError && error.status === 403

  async function runOnce(): Promise<SyncOutcome> {
    try {
      await bound
      assertFresh = await storeGuard(db)
      try {
        await attemptOnce()
      } catch (error) {
        if (!isForbidden(error)) throw error
        // A 403 is often a stale CSRF cookie (after a deploy): a safe authenticated request
        // reissues it, then try once more. Still 403: access is really refused.
        await apiFetch('/auth/me').catch(() => undefined)
        await attemptOnce()
      }
      attempt = 0
      setSyncBlocked(false)
      return 'ok'
    } catch (error) {
      if (error instanceof StaleStoreError) return 'stopped' // the store is another run's (or user's) now
      if (isForbidden(error)) {
        setSyncBlocked(true)
        return 'blocked'
      }
      if (error instanceof ApiError && error.status === 401) {
        setSyncBlocked(false)
        return 'stopped'
      }
      return 'retry'
    }
  }

  function scheduleRetry() {
    if (!started || timer !== null) return
    const delay = Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_MAX_MS)
    attempt += 1
    timer = setTimeout(() => {
      timer = null
      void syncNow()
    }, delay)
  }

  function syncNow(): Promise<SyncOutcome> {
    // Offline nothing can reach the server: skip the run and schedule no backoff. The `online` event starts it.
    if (!navigator.onLine) return Promise.resolve('retry')
    if (running) {
      again = true
      return running
    }
    running = (async () => {
      let outcome: SyncOutcome
      do {
        again = false
        outcome = await runExclusive(`rumbo-sync:${db.name}`, runOnce, lockWait.signal)
      } while (again && outcome === 'ok')
      return outcome
    })().finally(() => {
      running = null
    })
    void running.then((outcome) => {
      if (outcome === 'ok') completedAt = Date.now()
      if (outcome === 'retry') scheduleRetry()
    })
    return running
  }

  const onOnline = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    attempt = 0
    void syncNow()
  }

  return {
    syncNow,
    lastCompletedAt: () => completedAt,
    start() {
      if (started) return
      started = true
      // The caller has checked that the stored data is the signed-in user's: from now on this tab writes only for them.
      db.owner = undefined
      db.seenUser = undefined
      bound = db.getMeta<string>(USER_KEY).then((id) => void (db.owner = id))
      window.addEventListener('online', onOnline)
      const unsubscribe = onOutboxWrite(() => void syncNow())
      detach = () => {
        window.removeEventListener('online', onOnline)
        unsubscribe()
      }
      void syncNow()
    },
    async stop() {
      started = false
      detach?.()
      detach = null
      if (timer !== null) clearTimeout(timer)
      timer = null
      again = false
      lockWait.abort()
      lockWait = new AbortController()
      setSyncBlocked(false)
      clearSyncErrors()
      await running?.catch(() => undefined)
      setSyncBlocked(false) // a run that was in flight may have set it again
      clearSyncErrors()
    },
    async discardChange(key) {
      const trips = new Set<string>()
      let unknownTrip = false
      await db.transaction('rw', [...db.tables], async () => {
        const entry = await db.outbox.get(key)
        if (!entry?.quarantined) return
        if (entry.refused) {
          // Only its text is left, so nothing to restore or fetch.
          await db.outbox.delete(key)
          await holdAfterDependents(db, key)
          return
        }
        const all = await db.outbox.toArray()
        // Only this entry's own dependents go with it: other quarantined creates are separate problems.
        const others = all.filter((e) => e.key !== key).map(({ quarantined: _q, ...rest }) => rest)
        const doomedIds = heldIds([{ ...entry, quarantined: true }, ...others])
        // An undo goes as a whole: discarding one of its entries must not send the rest.
        // A kept refused create is never discarded along the way: only by its own button.
        const doomed = all.filter((e) => e.key === key || (!e.refused && (doomedIds.has(e.id) || (entry.undo && e.undo?.group === entry.undo.group))))
        // Resolve trips first: a doomed day may be deleted before its stops are visited.
        for (const e of doomed) {
          const local = await db.table<SyncedRow, string>(e.table).get(e.id)
          let trip: unknown = e.table === 'trips' ? e.id : (e.data.trip_id ?? e.before?.trip_id ?? local?.trip_id)
          if (typeof trip !== 'string' && (e.table === 'stops' || e.table === 'journal_entries')) {
            const dayId = e.data.day_id ?? e.before?.day_id ?? local?.day_id
            if (typeof dayId === 'string') trip = (await db.days.get(dayId))?.trip_id
          }
          if (typeof trip === 'string') trips.add(trip)
          else unknownTrip = true
        }
        for (const e of doomed) {
          const rows = db.table<SyncedRow, string>(e.table)
          if (e.before) await rows.put(e.before)
          else if (e.base_version === null) await rows.delete(e.id)
          await db.outbox.delete(e.key)
        }
        await reseatStops(doomed.flatMap((e) => (e.undo && e.table === 'stops' && e.before && !e.before.deleted_at ? [e.before] : [])))
        for (const e of doomed) await holdAfterDependents(db, e.key)
        if (unknownTrip) await db.setMeta(CURSOR_KEY, undefined)
        else if (trips.size > 0) {
          const pending = (await db.getMeta<string[]>(REFETCH_KEY)) ?? []
          await db.setMeta(REFETCH_KEY, [...new Set([...pending, ...trips])])
        }
      })
      // The pull skipped these rows while their edits were pending: fetch the server's version now.
      if (trips.size > 0 || unknownTrip) void syncNow()
    },
    async resolveConflict(key, choice, expectedRev) {
      await db.transaction('rw', [...db.tables], async () => {
        const entry = await db.outbox.get(key)
        if (!entry?.conflict) return
        if (expectedRev !== undefined && entry.rev !== expectedRev) return
        const server = entry.conflict.row
        if (choice === 'theirs') {
          const rows = db.table<SyncedRow, string>(entry.table)
          if (server) await rows.put(server)
          else if (entry.before) await rows.put(entry.before)
          else await rows.delete(entry.id)
          await db.outbox.delete(key)
          await holdAfterDependents(db, key)
          if (entry.table === 'stays') await reconcileStayAfterTheirs(db, entry.id)
        } else {
          const { conflict: _conflict, ...rest } = entry
          await db.outbox.put({
            ...rest,
            base_version: server ? server.version : entry.base_version,
            rev: entry.rev + 1,
          })
        }
      })
      if (choice === 'mine') await syncNow()
    },
  }
}
