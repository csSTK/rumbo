import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { describe, expect, it } from 'vitest'
import { RumboDb } from './db'

describe('RumboDb', () => {
  it('clearAll removes offline document files too', async () => {
    const db = new RumboDb('test-db-clearall')
    await db.document_files.put({
      id: 'a',
      meta: {
        id: 'a',
        kind: 'passport',
        title: 'P',
        expires_on: null,
        trip_id: null,
        content_type: 'application/pdf',
        size: 1,
        created_at: '2026-11-01T00:00:00Z',
      },
      data: new Uint8Array([1]).buffer,
    })
    await db.clearAll()
    expect(await db.document_files.count()).toBe(0)
    await db.delete()
  })
})

describe('RumboDb upgrade', () => {
  it('forgets the pull cursor when bookings are added, so earlier bookings are pulled', async () => {
    const name = `upgrade-${crypto.randomUUID()}`
    const old = new Dexie(name)
    old.version(1).stores({
      trips: 'id', days: 'id, trip_id', stops: 'id, day_id', places: 'id', route_legs: 'id, trip_id',
      memberships: 'trip_id', outbox: 'key, table', meta: 'key',
    })
    await old.table('meta').put({ key: 'cursor', value: 'c9' })
    await old.table('meta').put({ key: 'other', value: 1 })
    old.close()

    const db = new RumboDb(name)
    expect(await db.getMeta('cursor')).toBeUndefined()
    expect(await db.getMeta('other')).toBe(1)
    await db.delete()
  })
})
