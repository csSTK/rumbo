import type { RumboDb, SyncedRow } from '../../shared/offline/db'
import { enqueueChange } from '../../shared/offline/outbox'

/**
 * My private notes, read from Dexie and written to Dexie plus the outbox (same code online and
 * offline; the sync engine pushes). The server only ever sends the signed-in user's own notes and
 * the local store is wiped on sign-out, so every local row is mine. A note has one target (the
 * trip, a day or a stop) that is fixed after create; clearing the text deletes the note.
 */

/** Same cap as the server (`PrivateNoteWrite`). */
export const NOTE_TEXT_MAX = 20000

export type NoteTarget = { kind: 'trip' } | { kind: 'day'; id: string } | { kind: 'stop'; id: string }

export interface PrivateNoteRow {
  id: string
  version: number
  text: string
}

const live = (row: SyncedRow) => !row.deleted_at
const clean = (text: string) => text.trim().slice(0, NOTE_TEXT_MAX).trim()

function matches(row: SyncedRow, target: NoteTarget): boolean {
  const day = (row.day_id as string | null | undefined) ?? null
  const stop = (row.stop_id as string | null | undefined) ?? null
  if (target.kind === 'day') return day === target.id && stop === null
  if (target.kind === 'stop') return stop === target.id && day === null
  return day === null && stop === null
}

async function find(db: RumboDb, tripId: string, target: NoteTarget): Promise<SyncedRow | undefined> {
  const rows = await db.private_notes.where('trip_id').equals(tripId).toArray()
  return rows.find((r) => live(r) && matches(r, target))
}

/** My live note of the target, or null. */
export async function readNote(db: RumboDb, tripId: string, target: NoteTarget): Promise<PrivateNoteRow | null> {
  const row = await find(db, tripId, target)
  return row ? { id: row.id, version: row.version, text: (row.text as string | undefined) ?? '' } : null
}

/**
 * Saves my note of the target: updates the live note, else creates one; empty text deletes it.
 * Returns the note id, or null when nothing is left.
 */
export async function writeSaveNote(db: RumboDb, tripId: string, target: NoteTarget, text: string): Promise<string | null> {
  const mine = await find(db, tripId, target)
  const trimmed = clean(text)
  if (!trimmed) {
    if (mine) await enqueueChange(db, 'private_notes', mine.id, {}, { deleted: true })
    return null
  }
  if (mine) {
    await enqueueChange(db, 'private_notes', mine.id, { text: trimmed })
    return mine.id
  }
  const id = crypto.randomUUID()
  const data: Record<string, unknown> = { trip_id: tripId, text: trimmed }
  if (target.kind === 'day') data.day_id = target.id
  if (target.kind === 'stop') data.stop_id = target.id
  await enqueueChange(db, 'private_notes', id, data)
  return id
}

/**
 * Hides my notes of deleted days and stops at once (a local tombstone, no outbox entry: the
 * server tombstones them when the delete syncs). Queued edits of them are dropped so no push
 * lands on a deleted target.
 */
export async function hideNotesOfTargets(db: RumboDb, targets: { dayIds?: string[]; stopIds?: string[] }): Promise<void> {
  const days = new Set(targets.dayIds ?? [])
  const stops = new Set(targets.stopIds ?? [])
  if (days.size === 0 && stops.size === 0) return
  const now = new Date().toISOString()
  for (const row of await db.private_notes.toArray()) {
    if (!live(row)) continue
    const day = row.day_id as string | null | undefined
    const stop = row.stop_id as string | null | undefined
    if (!((day && days.has(day)) || (stop && stops.has(stop)))) continue
    await db.outbox.delete(`private_notes:${row.id}`)
    await db.private_notes.put({ ...row, deleted_at: now })
  }
}
