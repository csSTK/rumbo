import { type RumboDb, SYNC_TABLES, type SyncedRow, type SyncTableName } from '../../shared/offline/db'
import { db as appDb } from '../../shared/offline/db'
import { enqueueChange } from '../../shared/offline/outbox'
import { useLive } from '../../shared/offline/useLive'
import type { ProposalApplied, UndoChange } from './api'

/** Dexie meta key that marks a proposal as undone on this device. */
export const undoMetaKey = (messageId: string) => `assistantUndo:${messageId}`

export type UndoState = 'available' | 'undone' | 'hidden'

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

/**
 * Whether Undo is offered: the proposal has an undo plan, was not undone yet, every touched day
 * still looks like right after the confirm (version, lodging, live stops and their versions), every
 * row the undo changes still has the version it expects, and none of those rows has a local edit queued.
 */
export async function readUndoState(db: RumboDb, messageId: string, applied: ProposalApplied | null | undefined): Promise<UndoState> {
  if (!applied?.undo) return 'hidden'
  if ((await db.getMeta<boolean>(undoMetaKey(messageId))) === true) return 'undone'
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
  return 'available'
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
  const tables = new Set<string>(['days', 'stops', 'lodgings', 'outbox', 'meta'])
  for (const c of undo) if (isTable(c.table)) tables.add(c.table)
  return db.transaction('rw', [...tables].map((n) => db.table(n)), async () => {
    if ((await readUndoState(db, messageId, applied)) !== 'available') return false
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
      await enqueueChange(db, c.table, c.id, c.data, { deleted: c.deleted === true })
    }
    const ids = new Set([...written].map((k) => k.slice(k.indexOf(':') + 1)))
    for (const dayId of days) await renumber(db, dayId, ids)
    await db.setMeta(undoMetaKey(messageId), true)
    return true
  })
}

/** The undo state of a card, live: also whether the undo is still waiting to sync. */
export function useUndoState(messageId: string | undefined, applied: ProposalApplied | null | undefined): { state: UndoState; pending: boolean } {
  const result = useLive(async () => {
    if (!messageId || !applied?.undo) return { state: 'hidden' as UndoState, pending: false }
    const state = await readUndoState(appDb, messageId, applied)
    let pending = false
    if (state === 'undone') {
      for (const c of applied.undo) if (await appDb.outbox.get(`${c.table}:${c.id}`)) pending = true
    }
    return { state, pending }
  }, [messageId, applied])
  return result ?? { state: 'hidden', pending: false }
}
