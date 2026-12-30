import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { RumboDb } from '../../shared/offline/db'
import { NOTE_TEXT_MAX, hideNotesOfTargets, readNote, writeSaveNote, type NoteTarget } from './local'

const TRIP = 't1'
const DAY: NoteTarget = { kind: 'day', id: 'd1' }
const STOP: NoteTarget = { kind: 'stop', id: 's1' }
const TRIP_TARGET: NoteTarget = { kind: 'trip' }
let db: RumboDb

beforeEach(() => {
  db = new RumboDb(`notes-${crypto.randomUUID()}`)
})

describe('local private notes', () => {
  it('reads a note an undo moved off its deleted day as the trip note and edits it in place', async () => {
    await db.private_notes.put({ id: 'n1', version: 1, deleted_at: null, trip_id: TRIP, day_id: 'd1', stop_id: null, text: 'secret' })
    await hideNotesOfTargets(db, { dayIds: ['d1'] })
    expect(await readNote(db, TRIP, TRIP_TARGET)).toBeNull()
    // The server kept the note and pulled it back as the author's trip note.
    await db.private_notes.put({ id: 'n1', version: 2, deleted_at: null, trip_id: TRIP, day_id: null, stop_id: null, text: 'secret' })
    expect((await readNote(db, TRIP, TRIP_TARGET))?.text).toBe('secret')
    expect(await readNote(db, TRIP, DAY)).toBeNull()
    expect(await writeSaveNote(db, TRIP, TRIP_TARGET, 'secret 2')).toBe('n1')
    expect((await db.outbox.get('private_notes:n1'))?.data).toEqual({ text: 'secret 2' })
  })

  it('creates a trimmed note for each target, queued with trip and target ids', async () => {
    const trip = await writeSaveNote(db, TRIP, TRIP_TARGET, '  Pack warm  ')
    const day = await writeSaveNote(db, TRIP, DAY, 'Day idea')
    const stop = await writeSaveNote(db, TRIP, STOP, 'Ask for the window table')
    expect((await readNote(db, TRIP, TRIP_TARGET))?.text).toBe('Pack warm')
    expect((await readNote(db, TRIP, DAY))?.text).toBe('Day idea')
    expect((await readNote(db, TRIP, STOP))?.text).toBe('Ask for the window table')
    expect((await db.outbox.get(`private_notes:${trip}`))?.data).toEqual({ trip_id: TRIP, text: 'Pack warm' })
    expect((await db.outbox.get(`private_notes:${day}`))?.data).toEqual({ trip_id: TRIP, day_id: 'd1', text: 'Day idea' })
    expect((await db.outbox.get(`private_notes:${stop}`))?.data).toEqual({ trip_id: TRIP, stop_id: 's1', text: 'Ask for the window table' })
  })

  it('does not mix up notes of different targets', async () => {
    await writeSaveNote(db, TRIP, DAY, 'day note')
    expect(await readNote(db, TRIP, TRIP_TARGET)).toBeNull()
    expect(await readNote(db, TRIP, STOP)).toBeNull()
    expect(await readNote(db, TRIP, { kind: 'day', id: 'other' })).toBeNull()
  })

  it('updates the existing note instead of creating a second one, queuing only the text', async () => {
    await db.private_notes.put({ id: 'n1', version: 2, deleted_at: null, trip_id: TRIP, day_id: 'd1', stop_id: null, text: 'old' })
    const id = await writeSaveNote(db, TRIP, DAY, ' new ')
    expect(id).toBe('n1')
    expect(await db.private_notes.count()).toBe(1)
    expect((await readNote(db, TRIP, DAY))?.text).toBe('new')
    expect(await db.outbox.get('private_notes:n1')).toMatchObject({ base_version: 2, data: { text: 'new' } })
  })

  it('deletes the note when the text is cleared', async () => {
    await db.private_notes.put({ id: 'n1', version: 2, deleted_at: null, trip_id: TRIP, day_id: null, stop_id: null, text: 'old' })
    expect(await writeSaveNote(db, TRIP, TRIP_TARGET, '   ')).toBeNull()
    expect(await readNote(db, TRIP, TRIP_TARGET)).toBeNull()
    expect((await db.outbox.get('private_notes:n1'))?.deleted).toBe(true)
  })

  it('does nothing when clearing a note that does not exist', async () => {
    expect(await writeSaveNote(db, TRIP, STOP, '')).toBeNull()
    expect(await db.outbox.count()).toBe(0)
  })

  it('ignores deleted notes and caps long text', async () => {
    await db.private_notes.put({ id: 'n1', version: 3, deleted_at: '2026-11-01T00:00:00Z', trip_id: TRIP, day_id: 'd1', stop_id: null, text: 'gone' })
    expect(await readNote(db, TRIP, DAY)).toBeNull()
    const id = await writeSaveNote(db, TRIP, DAY, 'x'.repeat(NOTE_TEXT_MAX + 7))
    expect((await db.private_notes.get(id!))?.text).toHaveLength(NOTE_TEXT_MAX)
  })

  it('is emptied by clearAll (wipe on user switch)', async () => {
    await writeSaveNote(db, TRIP, DAY, 'mine')
    await db.clearAll()
    expect(await db.private_notes.count()).toBe(0)
    expect(await readNote(db, TRIP, DAY)).toBeNull()
  })
})
