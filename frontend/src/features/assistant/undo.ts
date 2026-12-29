import { type RumboDb, SYNC_TABLES, type SyncedRow, type SyncTableName } from '../../shared/offline/db'
import { db as appDb } from '../../shared/offline/db'
import { enqueueChange, MAX_CHANGES, undoRefusedGroupKey, undoRefusedKey } from '../../shared/offline/outbox'
import { useLive } from '../../shared/offline/useLive'
import type { ProposalApplied, UndoChange } from './api'

/** Dexie meta key that marks a proposal as undone on this device. */
export const undoMetaKey = (messageId: string) => `assistantUndo:${messageId}`

/** 'refused': it was undone here, then the server turned it down and the rows came back. */
export type UndoState = 'available' | 'undone' | 'refused' | 'hidden'

/** Why the server refused an undo: the member lost the right to edit, a row is gone, or the plan's rows changed. */
export type RefusalCause = 'forbidden' | 'not_found' | 'content'

/** The cause behind the group marker (the first refusal code; an older `true` means content/outdated). */
export async function readRefusalCause(db: RumboDb, messageId: string): Promise<RefusalCause> {
  const v = await db.getMeta<unknown>(undoRefusedGroupKey(messageId))
  return v === 'forbidden' || v === 'not_found' ? v : 'content'
}

const isLive = (row: SyncedRow | undefined): row is SyncedRow => !!row && !row.deleted_at
const isTable = (name: string): name is SyncTableName => (SYNC_TABLES as readonly string[]).includes(name)

/** The first change per row: later changes on the same row build on the earlier one's version. */
function firstPerRow(undo: UndoChange[]): UndoChange[] {
  const seen = new Set<string>()
  return undo.filter((c) => {
    const key = `${c.table}:${c.id}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

const rowKey = (c: UndoChange) => `${c.table}:${c.id}`
/** Deletes that take other rows with them: the server checks these before it runs them. */
const isGuarded = (c: UndoChange) => c.deleted === true && (c.table === 'days' || c.table === 'stops')

/**
 * Whether something on this device hangs off a day or stop the plan deletes: all of it was added after the
 * confirm. Photos and tracks are not stored here, the server refuses the delete for those.
 */
async function hasAddedContent(db: RumboDb, undo: UndoChange[]): Promise<boolean> {
  const days = new Set(undo.filter((c) => c.table === 'days' && c.deleted).map((c) => c.id))
  const stops = new Set(undo.filter((c) => c.table === 'stops' && c.deleted).map((c) => c.id))
  if (days.size === 0 && stops.size === 0) return false
  const on = (ids: Set<string>, id: unknown) => typeof id === 'string' && ids.has(id)
  const found = await Promise.all([
    db.journal_entries.filter((r) => isLive(r) && on(days, r.day_id)).count(),
    db.day_absences.filter((r) => isLive(r) && on(days, r.day_id)).count(),
    db.private_notes.filter((r) => isLive(r) && (on(days, r.day_id) || on(stops, r.stop_id))).count(),
    db.bookings.filter((r) => isLive(r) && on(stops, r.stop_id)).count(),
  ])
  return found.some((n) => n > 0)
}

/**
 * Whether Undo is offered: the proposal has an undo plan, was not undone yet, every touched day
 * still looks like right after the confirm (version, lodging, live stops and their versions), every
 * row the undo changes still has the version it expects, none of those rows has a local edit queued, and
 * nothing was added to what it deletes.
 */
export async function readUndoState(db: RumboDb, messageId: string, applied: ProposalApplied | null | undefined): Promise<UndoState> {
  if (!applied?.undo) return 'hidden'
  if ((await db.getMeta<boolean>(undoMetaKey(messageId))) === true) {
    return (await isRefused(db, messageId, applied.undo)) ? 'refused' : 'undone'
  }
  return readFreshState(db, applied)
}

/**
 * Whether a refused undo can be tried again: the server turned it down and the rows came back, nothing local hangs off
 * what it deletes and every row matches the plan. The card keeps its 'refused' text and offers Undo next to it.
 */
export async function canRetryUndo(db: RumboDb, messageId: string, applied: ProposalApplied | null | undefined): Promise<boolean> {
  if (!applied?.undo || (await readUndoState(db, messageId, applied)) !== 'refused') return false
  // A retry cannot succeed after a lost right or a vanished row: the server would refuse it again.
  if ((await readRefusalCause(db, messageId)) !== 'content') return false
  return (await readFreshState(db, applied)) === 'available'
}

async function isRefused(db: RumboDb, messageId: string, undo: UndoChange[]): Promise<boolean> {
  if (await db.getMeta(undoRefusedGroupKey(messageId))) return true
  for (const c of undo) if (isGuarded(c) && (await db.getMeta(undoRefusedKey(rowKey(c))))) return true
  return false
}

/** The checks of an undo that was not run (or was refused and rolled back): does the plan still fit the rows? */
async function readFreshState(db: RumboDb, applied: ProposalApplied): Promise<UndoState> {
  if (!applied.undo) return 'hidden'
  // The server takes an undo in one push or not at all.
  if (firstPerRow(applied.undo).length > MAX_CHANGES) return 'hidden'
  const affected = new Set<string>()
  for (const d of applied.days) {
    const day = await db.days.get(d.day_id)
    if (!isLive(day) || day.version !== d.version || (day.lodging_id ?? null) !== d.lodging_id) return 'hidden'
    const stops = (await db.stops.where('day_id').equals(d.day_id).toArray()).filter(isLive)
    if (stops.length !== d.stops.length) return 'hidden'
    for (const s of d.stops) {
      const local = stops.find((x) => x.id === s.id)
      if (!local || local.version !== s.version) return 'hidden'
      affected.add(`stops:${s.id}`)
    }
    affected.add(`days:${d.day_id}`)
    // The day's lodging row must still be there and untouched: a split drive rewrites its place without touching
    // this day's version. The plan records no lodging version, so a synced change cannot be told apart; a queued one can.
    if (d.lodging_id) {
      const lodging = await db.lodgings.get(d.lodging_id)
      if (!isLive(lodging)) return 'hidden'
      // Version right after the confirm (absent on older plans): a later change, e.g. a synced split drive, hides Undo.
      if (d.lodging_version != null && lodging.version !== d.lodging_version) return 'hidden'
      affected.add(`lodgings:${d.lodging_id}`)
    }
  }
  for (const c of firstPerRow(applied.undo)) {
    affected.add(`${c.table}:${c.id}`)
    if (c.base_version === null) continue
    if (!isTable(c.table)) return 'hidden'
    const local = await db.table<SyncedRow, string>(c.table).get(c.id)
    if (!local || local.version !== c.base_version) return 'hidden'
  }
  for (const key of affected) if (await db.outbox.get(key)) return 'hidden'
  return (await hasAddedContent(db, applied.undo)) ? 'hidden' : 'available'
}

/** Closes gaps and ties among the live stops of a day (the server renumbers on its own). */
async function renumber(db: RumboDb, dayId: string, written: Set<string>) {
  const stops = (await db.stops.where('day_id').equals(dayId).toArray()).filter(isLive)
  stops.sort((a, b) => (a.position as number) - (b.position as number) || Number(written.has(b.id)) - Number(written.has(a.id)))
  for (const [i, s] of stops.entries()) if (s.position !== i) await db.stops.update(s.id, { position: i })
}

/**
 * Writes the undo plan through the outbox (optimistic local rows, base versions kept), so it works
 * offline and syncs later. Two changes on one row (lodging days) merge into one outbox entry. Returns false when Undo is not available (nothing is written).
 */
export async function runUndo(
  db: RumboDb,
  messageId: string,
  applied: ProposalApplied | null | undefined,
): Promise<boolean> {
  if (!applied?.undo) return false
  const undo = applied.undo
  // One transaction for the check, every local row, every outbox entry and the 'undone' marker: a write that
  // throws rolls all of it back (nothing half reverted, nothing queued). enqueueChange nests in it and tells
  // the outbox listeners only after the commit. No await on anything but Dexie in here.
  const tables = new Set<string>(['days', 'stops', 'lodgings', 'journal_entries', 'day_absences', 'private_notes', 'bookings', 'outbox', 'meta'])
  for (const c of undo) if (isTable(c.table)) tables.add(c.table)
  return db.transaction('rw', [...tables].map((n) => db.table(n)), async () => {
    const state = await readUndoState(db, messageId, applied)
    if (state !== 'available' && !(state === 'refused' && (await canRetryUndo(db, messageId, applied)))) return false
    // A retry after a refusal: the old refusal markers would read the new undo as refused again.
    await db.meta.delete(undoRefusedGroupKey(messageId))
    for (const c of undo) await db.meta.delete(undoRefusedKey(rowKey(c)))
    // Each guarded delete names the whole undo, so the server applies or refuses it as one.
    const undoWith = [...new Set(undo.map(rowKey))]
    const written = new Set<string>()
    const days = new Set<string>()
    for (const c of undo) {
      if (!isTable(c.table)) continue
      const key = `${c.table}:${c.id}`
      if (c.table === 'stops') {
        const prior = await db.stops.get(c.id)
        if (prior?.day_id) days.add(prior.day_id as string)
        if (typeof c.data.day_id === 'string') days.add(c.data.day_id)
      }
      written.add(key)
      const data = isGuarded(c) ? { ...c.data, undo_with: undoWith } : c.data
      await enqueueChange(db, c.table, c.id, data, { deleted: c.deleted === true, undo: messageId })
    }
    const ids = new Set([...written].map((k) => k.slice(k.indexOf(':') + 1)))
    for (const dayId of days) await renumber(db, dayId, ids)
    await db.setMeta(undoMetaKey(messageId), true)
    return true
  })
}

/** The undo state of a card, live: also whether the undo is still waiting to sync. */
export function useUndoState(messageId: string | undefined, applied: ProposalApplied | null | undefined): { state: UndoState; pending: boolean; canRetry: boolean; cause: RefusalCause } {
  const result = useLive(async () => {
    if (!messageId || !applied?.undo) return { state: 'hidden' as UndoState, pending: false, canRetry: false, cause: 'content' as RefusalCause }
    const state = await readUndoState(appDb, messageId, applied)
    const canRetry = state === 'refused' && (await canRetryUndo(appDb, messageId, applied))
    let pending = false
    if (state === 'undone') {
      for (const c of applied.undo) if (await appDb.outbox.get(`${c.table}:${c.id}`)) pending = true
    }
    const cause = state === 'refused' ? await readRefusalCause(appDb, messageId) : 'content'
    return { state, pending, canRetry, cause }
  }, [messageId, applied])
  return result ?? { state: 'hidden', pending: false, canRetry: false, cause: 'content' }
}
