import type { RumboDb, SyncedRow } from '../../shared/offline/db'
import { enqueueChange } from '../../shared/offline/outbox'
import { JOURNAL_TEXT_MAX, type JournalEntry } from './api'

/**
 * Journal entries as the UI sees them: read from Dexie, written to Dexie plus the outbox (same
 * code online and offline; the sync engine pushes). The server sets the author on create; the
 * local author is only what the entry shows until the first sync.
 */

const live = (row: SyncedRow) => !row.deleted_at

function toEntry(row: SyncedRow): JournalEntry {
  const r = row as unknown as Partial<JournalEntry>
  return { author_user_id: null, ...r, id: row.id, version: row.version, day_id: row.day_id as string, text: r.text ?? '' }
}

const clean = (text: string) => text.trim().slice(0, JOURNAL_TEXT_MAX).trim()

/** The day's live entries, oldest first. */
export async function readEntries(db: RumboDb, dayId: string): Promise<JournalEntry[]> {
  const day = await db.days.get(dayId)
  if (!day || !live(day)) return []
  return (await db.journal_entries.where('day_id').equals(dayId).toArray())
    .filter(live)
    .map(toEntry)
    .sort((a, b) => (a.created_at ?? '￿').localeCompare(b.created_at ?? '￿') || a.id.localeCompare(b.id))
}

/** Queues a new entry by `userId` (the author shown locally); null for empty text or an unknown day. */
export async function writeCreateEntry(db: RumboDb, dayId: string, text: string, userId: string | null): Promise<string | null> {
  const trimmed = clean(text)
  if (!trimmed || !(await db.days.get(dayId))) return null
  const id = crypto.randomUUID()
  await enqueueChange(db, 'journal_entries', id, { day_id: dayId, text: trimmed })
  await db.journal_entries.update(id, { author_user_id: userId, created_at: new Date().toISOString() })
  return id
}

export async function writeUpdateEntry(db: RumboDb, id: string, text: string): Promise<void> {
  const trimmed = clean(text)
  if (!trimmed || !(await db.journal_entries.get(id))) return
  await enqueueChange(db, 'journal_entries', id, { text: trimmed })
}

export async function writeDeleteEntry(db: RumboDb, id: string): Promise<void> {
  if (!(await db.journal_entries.get(id))) return
  await enqueueChange(db, 'journal_entries', id, {}, { deleted: true })
}

/**
 * Saves "my" note of a day: one entry per author. Updates the user's live entry, else creates
 * one; empty text deletes it. Returns the entry id, or null when nothing is left.
 */
export async function writeSaveMyEntry(db: RumboDb, dayId: string, text: string, userId: string): Promise<string | null> {
  const mine = (await readEntries(db, dayId)).find((e) => e.author_user_id === userId)
  if (!clean(text)) {
    if (mine) await writeDeleteEntry(db, mine.id)
    return null
  }
  if (!mine) return writeCreateEntry(db, dayId, text, userId)
  await writeUpdateEntry(db, mine.id, text)
  return mine.id
}
