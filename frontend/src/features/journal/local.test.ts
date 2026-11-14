import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { RumboDb } from '../../shared/offline/db'
import { JOURNAL_TEXT_MAX } from './api'
import { readEntries, writeCreateEntry, writeDeleteEntry, writeSaveMyEntry, writeUpdateEntry } from './local'

const DAY = 'd1'
let db: RumboDb

function row(id: string, author: string | null, over: Record<string, unknown> = {}) {
  return { id, version: 1, deleted_at: null, day_id: DAY, author_user_id: author, text: id, created_at: `2026-11-0${id.length}T10:00:00Z`, ...over }
}

beforeEach(async () => {
  db = new RumboDb(`journal-${crypto.randomUUID()}`)
  await db.days.put({ id: DAY, version: 1, deleted_at: null, trip_id: 't1' })
})

describe('local journal writes', () => {
  it('creates a trimmed entry with the local author, queued without the author', async () => {
    const id = await writeCreateEntry(db, DAY, '  Lovely day  ', 'u1')
    expect(await readEntries(db, DAY)).toMatchObject([{ id, text: 'Lovely day', author_user_id: 'u1' }])
    const entry = await db.outbox.get(`journal_entries:${id}`)
    expect(entry?.base_version).toBeNull()
    expect(entry?.data).toEqual({ day_id: DAY, text: 'Lovely day' })
  })

  it('refuses empty text and an unknown day, and caps long text', async () => {
    expect(await writeCreateEntry(db, DAY, '   ', 'u1')).toBeNull()
    expect(await writeCreateEntry(db, 'nope', 'x', 'u1')).toBeNull()
    expect(await db.journal_entries.count()).toBe(0)
    const id = await writeCreateEntry(db, DAY, 'x'.repeat(JOURNAL_TEXT_MAX + 5), 'u1')
    expect((await readEntries(db, DAY))[0].text).toHaveLength(JOURNAL_TEXT_MAX)
    expect(id).toBeTruthy()
  })

  it('updates the text and queues only the text with the base version', async () => {
    await db.journal_entries.put(row('a', 'u1') as never)
    await writeUpdateEntry(db, 'a', ' Edited ')
    expect((await readEntries(db, DAY))[0].text).toBe('Edited')
    const entry = await db.outbox.get('journal_entries:a')
    expect(entry).toMatchObject({ base_version: 1, data: { text: 'Edited' } })
    await writeUpdateEntry(db, 'a', '  ')
    expect((await readEntries(db, DAY))[0].text).toBe('Edited')
  })

  it('deletes: hidden locally, queued as a delete; an unsynced entry just disappears', async () => {
    await db.journal_entries.put(row('a', 'u1') as never)
    await writeDeleteEntry(db, 'a')
    expect(await readEntries(db, DAY)).toEqual([])
    expect((await db.outbox.get('journal_entries:a'))?.deleted).toBe(true)
    const id = (await writeCreateEntry(db, DAY, 'tmp', 'u1'))!
    await writeDeleteEntry(db, id)
    expect(await db.outbox.get(`journal_entries:${id}`)).toBeUndefined()
    expect(await db.journal_entries.get(id)).toBeUndefined()
  })

  it('reads several entries of a day, oldest first, and none of other days or deleted ones', async () => {
    await db.journal_entries.bulkPut([
      row('bbb', 'u2'),
      row('a', 'u1'),
      row('cc', 'u3', { deleted_at: '2026-11-09T00:00:00Z' }),
      row('z', 'u1', { day_id: 'other' }),
    ] as never)
    expect((await readEntries(db, DAY)).map((e) => e.id)).toEqual(['a', 'bbb'])
  })

  it('reads nothing for a deleted or unknown day', async () => {
    await db.journal_entries.put(row('a', 'u1') as never)
    await db.days.update(DAY, { deleted_at: '2026-11-09T00:00:00Z' })
    expect(await readEntries(db, DAY)).toEqual([])
  })

  it('saves my entry: creates once, then updates, and empty text deletes; others stay untouched', async () => {
    await db.journal_entries.put(row('o', 'u2') as never)
    const id = await writeSaveMyEntry(db, DAY, 'First', 'u1')
    expect(await writeSaveMyEntry(db, DAY, 'Second', 'u1')).toBe(id)
    const mine = (await readEntries(db, DAY)).filter((e) => e.author_user_id === 'u1')
    expect(mine).toMatchObject([{ id, text: 'Second' }])
    expect((await db.outbox.get(`journal_entries:${id}`))?.data).toEqual({ day_id: DAY, text: 'Second' })
    expect(await writeSaveMyEntry(db, DAY, '  ', 'u1')).toBeNull()
    expect((await readEntries(db, DAY)).map((e) => e.id)).toEqual(['o'])
  })
})
