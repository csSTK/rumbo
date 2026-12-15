import 'fake-indexeddb/auto'
import Dexie from 'dexie'
import { describe, expect, it } from 'vitest'
import { RumboDb, SYNC_TABLES } from './db'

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
  it('upgrades a dev install (v1 + v2): drops the pull cursor, keeps vault files, adds the new tables', async () => {
    const name = `upgrade-${crypto.randomUUID()}`
    const old = new Dexie(name)
    old.version(1).stores({
      trips: 'id', days: 'id, trip_id', stops: 'id, day_id', places: 'id', route_legs: 'id, trip_id',
      memberships: 'trip_id', outbox: 'key, table', meta: 'key',
    })
    old.version(2).stores({ document_files: 'id' })
    await old.table('meta').put({ key: 'cursor', value: 'c9' })
    await old.table('meta').put({ key: 'other', value: 1 })
    await old.table('document_files').put({ id: 'd1', meta: { id: 'd1' }, data: new ArrayBuffer(1) })
    await old.table('trips').put({ id: 't1', version: 1 })
    old.close()

    const db = new RumboDb(name)
    expect(await db.getMeta('cursor')).toBeUndefined()
    expect(await db.getMeta('other')).toBe(1)
    expect(await db.document_files.count()).toBe(1)
    expect(await db.trips.count()).toBe(1)
    expect(await db.bookings.count()).toBe(0)
    expect(await db.offline_trips.count()).toBe(0)
    expect(await db.attachments.count()).toBe(0)
    expect(await db.attachment_files.count()).toBe(0)
    await db.delete()
  })
})

describe('RumboDb upgrade from v4', () => {
  it('adds the expenses table and keeps existing data', async () => {
    const name = `upgrade4-${crypto.randomUUID()}`
    const old = new Dexie(name)
    old.version(1).stores({
      trips: 'id', days: 'id, trip_id', stops: 'id, day_id', places: 'id', route_legs: 'id, trip_id',
      memberships: 'trip_id', outbox: 'key, table', meta: 'key',
    })
    old.version(2).stores({ document_files: 'id' })
    old.version(3).stores({ bookings: 'id, trip_id' })
    old.version(4).stores({ offline_trips: 'trip_id', attachments: 'booking_id, trip_id', attachment_files: 'booking_id' })
    await old.table('meta').put({ key: 'cursor', value: 'c9' })
    await old.table('bookings').put({ id: 'b1', trip_id: 't1', version: 1 })
    old.close()

    const db = new RumboDb(name)
    expect(await db.bookings.count()).toBe(1)
    expect(await db.expenses.count()).toBe(0)
    // Expenses never synced before: the cursor is dropped so the next pull brings the earlier ones.
    expect(await db.getMeta('cursor')).toBeUndefined()
    await db.expenses.put({ id: 'e1', version: 1, trip_id: 't1' })
    expect(await db.expenses.where('trip_id').equals('t1').count()).toBe(1)
    await db.delete()
  })
})

describe('RumboDb upgrade from v5', () => {
  it('adds the settlements table, keeps expenses and drops the cursor', async () => {
    const name = `upgrade5-${crypto.randomUUID()}`
    const old = new Dexie(name)
    old.version(1).stores({
      trips: 'id', days: 'id, trip_id', stops: 'id, day_id', places: 'id', route_legs: 'id, trip_id',
      memberships: 'trip_id', outbox: 'key, table', meta: 'key',
    })
    old.version(2).stores({ document_files: 'id' })
    old.version(3).stores({ bookings: 'id, trip_id' })
    old.version(4).stores({ offline_trips: 'trip_id', attachments: 'booking_id, trip_id', attachment_files: 'booking_id' })
    old.version(5).stores({ expenses: 'id, trip_id' })
    await old.table('meta').put({ key: 'cursor', value: 'c9' })
    await old.table('expenses').put({ id: 'e1', trip_id: 't1', version: 1 })
    old.close()

    const db = new RumboDb(name)
    expect(await db.expenses.count()).toBe(1)
    expect(await db.settlements.count()).toBe(0)
    expect(await db.getMeta('cursor')).toBeUndefined()
    await db.settlements.put({ id: 's1', version: 1, trip_id: 't1' })
    expect(await db.settlements.where('trip_id').equals('t1').count()).toBe(1)
    await db.delete()
  })
})

describe('RumboDb attachments', () => {
  it('clearAll removes the visited meta entry', async () => {
    const db = new RumboDb(`wipe-${crypto.randomUUID()}`)
    await db.setMeta('visited', { payload: {}, fetchedAt: '2026-12-01T10:00:00.000Z' })
    await db.clearAll()
    expect(await db.getMeta('visited')).toBeUndefined()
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

describe('RumboDb upgrade from v6', () => {
  it('adds the stays table, keeps existing data and drops the cursor', async () => {
    const name = `upgrade6-${crypto.randomUUID()}`
    const old = new Dexie(name)
    old.version(1).stores({
      trips: 'id', days: 'id, trip_id', stops: 'id, day_id', places: 'id', route_legs: 'id, trip_id',
      memberships: 'trip_id', outbox: 'key, table', meta: 'key',
    })
    old.version(2).stores({ document_files: 'id' })
    old.version(3).stores({ bookings: 'id, trip_id' })
    old.version(4).stores({ offline_trips: 'trip_id', attachments: 'booking_id, trip_id', attachment_files: 'booking_id' })
    old.version(5).stores({ expenses: 'id, trip_id' })
    old.version(6).stores({ settlements: 'id, trip_id' })
    await old.table('meta').put({ key: 'cursor', value: 'c9' })
    await old.table('days').put({ id: 'd1', trip_id: 't1', version: 1 })
    await old.table('settlements').put({ id: 's1', trip_id: 't1', version: 1 })
    old.close()

    const db = new RumboDb(name)
    expect(await db.days.count()).toBe(1)
    expect(await db.settlements.count()).toBe(1)
    expect(await db.stays.count()).toBe(0)
    expect(await db.getMeta('cursor')).toBeUndefined()
    await db.stays.put({ id: 'y1', version: 1, trip_id: 't1' })
    expect(await db.stays.where('trip_id').equals('t1').count()).toBe(1)
    await db.clearAll()
    expect(await db.stays.count()).toBe(0)
    await db.delete()
  })

  it('adds the checklist_items table and drops the cursor', async () => {
    const name = `upgrade9-${crypto.randomUUID()}`
    const old = new Dexie(name)
    old.version(1).stores({
      trips: 'id', days: 'id, trip_id', stops: 'id, day_id', places: 'id', route_legs: 'id, trip_id',
      memberships: 'trip_id', outbox: 'key, table', meta: 'key',
    })
    old.version(8).stores({ stays: 'id, trip_id', transport_status: 'id, booking_id, trip_id' })
    await old.table('meta').put({ key: 'cursor', value: 'c9' })
    await old.table('days').put({ id: 'd1', trip_id: 't1', version: 1 })
    old.close()

    const db = new RumboDb(name)
    expect(await db.days.count()).toBe(1)
    expect(await db.checklist_items.count()).toBe(0)
    expect(await db.getMeta('cursor')).toBeUndefined()
    await db.checklist_items.put({ id: 'c1', version: 1, trip_id: 't1' })
    expect(await db.checklist_items.where('trip_id').equals('t1').count()).toBe(1)
    await db.clearAll()
    expect(await db.checklist_items.count()).toBe(0)
    await db.delete()
  })

  it('adds the journal_entries table and drops the cursor', async () => {
    const name = `upgrade10-${crypto.randomUUID()}`
    const old = new Dexie(name)
    old.version(1).stores({
      trips: 'id', days: 'id, trip_id', stops: 'id, day_id', places: 'id', route_legs: 'id, trip_id',
      memberships: 'trip_id', outbox: 'key, table', meta: 'key',
    })
    old.version(9).stores({ checklist_items: 'id, trip_id' })
    await old.table('meta').put({ key: 'cursor', value: 'c10' })
    await old.table('days').put({ id: 'd1', trip_id: 't1', version: 1 })
    old.close()

    const db = new RumboDb(name)
    expect(await db.days.count()).toBe(1)
    expect(await db.journal_entries.count()).toBe(0)
    expect(await db.getMeta('cursor')).toBeUndefined()
    await db.journal_entries.put({ id: 'j1', version: 1, day_id: 'd1' })
    expect(await db.journal_entries.where('day_id').equals('d1').count()).toBe(1)
    await db.clearAll()
    expect(await db.journal_entries.count()).toBe(0)
    await db.delete()
  })

  it('adds the private_notes table and drops the cursor', async () => {
    const name = `upgrade11-${crypto.randomUUID()}`
    const old = new Dexie(name)
    old.version(1).stores({
      trips: 'id', days: 'id, trip_id', stops: 'id, day_id', places: 'id', route_legs: 'id, trip_id',
      memberships: 'trip_id', outbox: 'key, table', meta: 'key',
    })
    old.version(10).stores({ journal_entries: 'id, day_id' })
    await old.table('meta').put({ key: 'cursor', value: 'c11' })
    await old.table('days').put({ id: 'd1', trip_id: 't1', version: 1 })
    old.close()

    const db = new RumboDb(name)
    expect(await db.days.count()).toBe(1)
    expect(await db.private_notes.count()).toBe(0)
    expect(await db.getMeta('cursor')).toBeUndefined()
    await db.private_notes.put({ id: 'n1', version: 1, trip_id: 't1', text: 'x' })
    expect(await db.private_notes.where('trip_id').equals('t1').count()).toBe(1)
    await db.clearAll()
    expect(await db.private_notes.count()).toBe(0)
    await db.delete()
  })

  it('adds the day_absences table and drops the cursor', async () => {
    const name = `upgrade12-${crypto.randomUUID()}`
    const old = new Dexie(name)
    old.version(1).stores({
      trips: 'id', days: 'id, trip_id', stops: 'id, day_id', places: 'id', route_legs: 'id, trip_id',
      memberships: 'trip_id', outbox: 'key, table', meta: 'key',
    })
    old.version(10).stores({ journal_entries: 'id, day_id' })
    old.version(11).stores({ private_notes: 'id, trip_id' })
    await old.table('meta').put({ key: 'cursor', value: 'c12' })
    old.close()

    const db = new RumboDb(name)
    expect(await db.day_absences.count()).toBe(0)
    expect(await db.getMeta('cursor')).toBeUndefined()
    await db.day_absences.put({ id: 'a1', version: 1, trip_id: 't1' })
    expect(await db.day_absences.where('trip_id').equals('t1').count()).toBe(1)
    expect(SYNC_TABLES.indexOf('day_absences')).toBe(SYNC_TABLES.indexOf('days') + 1)
    await db.clearAll()
    expect(await db.day_absences.count()).toBe(0)
    await db.delete()
  })

  it('adds the lodgings table, keeps existing data and drops the cursor', async () => {
    const name = `upgrade12-${crypto.randomUUID()}`
    const old = new Dexie(name)
    old.version(1).stores({
      trips: 'id', days: 'id, trip_id', stops: 'id, day_id', places: 'id', route_legs: 'id, trip_id',
      memberships: 'trip_id', outbox: 'key, table', meta: 'key',
    })
    old.version(7).stores({ stays: 'id, trip_id' })
    await old.table('meta').put({ key: 'cursor', value: 'c9' })
    await old.table('days').put({ id: 'd1', trip_id: 't1', version: 1 })
    old.close()

    const db = new RumboDb(name)
    expect(await db.days.count()).toBe(1)
    expect(await db.lodgings.count()).toBe(0)
    expect(await db.getMeta('cursor')).toBeUndefined()
    await db.lodgings.put({ id: 'l1', version: 1, trip_id: 't1' })
    expect(await db.lodgings.where('trip_id').equals('t1').count()).toBe(1)
    await db.clearAll()
    expect(await db.lodgings.count()).toBe(0)
    await db.delete()
  })

  it('drops the cursor when trips gain the currency column, keeping data', async () => {
    const name = `upgrade13-${crypto.randomUUID()}`
    const old = new Dexie(name)
    old.version(1).stores({
      trips: 'id', days: 'id, trip_id', stops: 'id, day_id', places: 'id', route_legs: 'id, trip_id',
      memberships: 'trip_id', outbox: 'key, table', meta: 'key',
    })
    old.version(13).stores({ lodgings: 'id, trip_id' })
    await old.table('meta').put({ key: 'cursor', value: 'c9' })
    await old.table('trips').put({ id: 't1', version: 1 })
    old.close()

    const db = new RumboDb(name)
    expect(await db.trips.count()).toBe(1)
    expect(await db.getMeta('cursor')).toBeUndefined()
    await db.delete()
  })
})

describe('RumboDb wishlist upgrade', () => {
  it('adds the wishlist_items table (trip and position index), drops the cursor and keeps existing data', async () => {
    const name = `upgrade15-${crypto.randomUUID()}`
    const old = new Dexie(name)
    old.version(1).stores({
      trips: 'id', days: 'id, trip_id', stops: 'id, day_id', places: 'id', route_legs: 'id, trip_id',
      memberships: 'trip_id', outbox: 'key, table', meta: 'key',
    })
    old.version(14).stores({ lodgings: 'id, trip_id' })
    await old.table('meta').put({ key: 'cursor', value: 'c14' })
    await old.table('trips').put({ id: 't1', version: 1 })
    await old.table('lodgings').put({ id: 'l1', trip_id: 't1', version: 1 })
    old.close()

    const db = new RumboDb(name)
    expect(await db.trips.count()).toBe(1)
    expect(await db.lodgings.count()).toBe(1)
    expect(await db.wishlist_items.count()).toBe(0)
    expect(await db.getMeta('cursor')).toBeUndefined()
    await db.wishlist_items.put({ id: 'w1', version: 1, trip_id: 't1', position: 0 })
    expect(await db.wishlist_items.where('[trip_id+position]').equals(['t1', 0]).count()).toBe(1)
    await db.clearAll()
    expect(await db.wishlist_items.count()).toBe(0)
    await db.delete()
  })
})

describe('RumboDb transit meta', () => {
  it('clearAll wipes stored transit plans and picked times', async () => {
    const db = new RumboDb(`transit-${crypto.randomUUID()}`)
    await db.setMeta('transit:t:a:b', { status: 'ok' })
    await db.setMeta('transitTime:t:a:b', '10:00')
    await db.clearAll()
    expect(await db.getMeta('transit:t:a:b')).toBeUndefined()
    expect(await db.getMeta('transitTime:t:a:b')).toBeUndefined()
    await db.delete()
  })
})
