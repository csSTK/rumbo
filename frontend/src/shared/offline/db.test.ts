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

describe('RumboDb attachments', () => {
  it('keeps the earlier data when the attachment tables are added', async () => {
    const name = `upgrade-${crypto.randomUUID()}`
    const old = new Dexie(name)
    old.version(1).stores({
      trips: 'id', days: 'id, trip_id', stops: 'id, day_id', places: 'id', route_legs: 'id, trip_id',
      memberships: 'trip_id', outbox: 'key, table', meta: 'key',
    })
    old.version(2).stores({ bookings: 'id, trip_id' })
    await old.table('trips').put({ id: 't1', version: 1 })
    old.close()

    const db = new RumboDb(name)
    expect(await db.trips.count()).toBe(1)
    expect(await db.attachments.count()).toBe(0)
    await db.delete()
  })

  it('clearAll wipes tickets and offline marks', async () => {
    const db = new RumboDb(`wipe-${crypto.randomUUID()}`)
    await db.attachments.put({ booking_id: 'b', trip_id: 't', version: 1, type: 'image/png', size: 3 })
    await db.attachment_files.put({ booking_id: 'b', data: new ArrayBuffer(3) })
    await db.offline_trips.put({ trip_id: 't' })
    await db.clearAll()
    expect(await db.attachments.count()).toBe(0)
    expect(await db.attachment_files.count()).toBe(0)
    expect(await db.offline_trips.count()).toBe(0)
    await db.delete()
  })
})
