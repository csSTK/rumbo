import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { RumboDb } from '../../shared/offline/db'
import type { PlaceResult } from '../trips/api'
import { ForbiddenError } from '../trips/local'
import { readWishlist, writeAddItem, writeAddItemOutcome, writeDeleteItem, writeMoveItem, writePatchItem } from './local'

const TRIP = 't1'
let db: RumboDb

const place = (id: string): PlaceResult => ({
  id, name: `Place ${id}`, longitude: 1, latitude: 2, address: null, country_code: 'ES', timezone: null, category: null,
})

async function seed(id: string, position: number, over: Record<string, unknown> = {}) {
  await db.places.put({ id: `p-${id}`, version: 1, deleted_at: null, name: `Place ${id}`, longitude: 1, latitude: 2, country_code: 'ES' })
  await db.wishlist_items.put({
    id, version: 1, deleted_at: null, trip_id: TRIP, place_id: `p-${id}`, note: null, category: null, position, ...over,
  })
}

beforeEach(async () => {
  db = new RumboDb(`wishlist-${crypto.randomUUID()}`)
  await db.trips.put({ id: TRIP, version: 1, deleted_at: null, title: 'T' })
  await db.memberships.put({ trip_id: TRIP, role: 'editor' })
})

const ids = async () => (await readWishlist(db, TRIP)).map((i) => i.id)
const positions = async () => (await readWishlist(db, TRIP)).map((i) => i.position)

describe('readWishlist', () => {
  it('joins the place, sorts by position and hides tombstones', async () => {
    await seed('b', 1)
    await seed('a', 0)
    await seed('gone', 2, { deleted_at: '2026-11-01T00:00:00Z' })
    const items = await readWishlist(db, TRIP)
    expect(items.map((i) => i.id)).toEqual(['a', 'b'])
    expect(items[0].place).toMatchObject({ id: 'p-a', name: 'Place a', country_code: 'ES' })
  })

  it('keeps the stored geocoder bbox of the place and drops an invalid one', async () => {
    await seed('a', 0)
    await db.places.update('p-a', { bbox: [0, 1, 2, 3] })
    await seed('b', 1)
    await db.places.update('p-b', { bbox: [2, 1, 0, 3] })
    const items = await readWishlist(db, TRIP)
    expect(items[0].place?.bbox).toEqual([0, 1, 2, 3])
    expect(items[1].place?.bbox).toBeUndefined()
  })

  it('is empty for a deleted trip and keeps an item whose place is missing with place null', async () => {
    await db.wishlist_items.put({ id: 'x', version: 1, trip_id: TRIP, place_id: 'nope', position: 0 })
    expect((await readWishlist(db, TRIP))[0].place).toBeNull()
    await db.trips.put({ id: TRIP, version: 2, deleted_at: '2026-11-01T00:00:00Z' })
    expect(await readWishlist(db, TRIP)).toEqual([])
  })
})

describe('wishlist writes', () => {
  it('adds an item at the end, caches the place without queueing it and queues a create without position', async () => {
    await seed('a', 0)
    const id = await writeAddItem(db, TRIP, place('new'), { note: '  nice  ', category: ' food ' })
    const items = await readWishlist(db, TRIP)
    expect(items.map((i) => i.id)).toEqual(['a', id])
    expect(items[1]).toMatchObject({ note: 'nice', category: 'food', position: 1, place: { name: 'Place new' } })
    const queued = await db.outbox.toArray()
    expect(queued.map((e) => e.table)).toEqual(['wishlist_items'])
    expect(queued[0].data).toEqual({ trip_id: TRIP, place_id: 'new', note: 'nice', category: 'food' })
    expect(queued[0].base_version).toBeNull()
  })

  it('returns the existing item instead of adding the same place twice', async () => {
    const first = await writeAddItem(db, TRIP, place('x'))
    expect(await writeAddItem(db, TRIP, place('x'))).toBe(first)
    expect(await ids()).toEqual([first])
    expect(await db.outbox.count()).toBe(1)
  })

  it('reports whether the place was already on the list', async () => {
    const first = await writeAddItemOutcome(db, TRIP, place('x'))
    expect(first.already).toBe(false)
    expect(await writeAddItemOutcome(db, TRIP, place('x'))).toEqual({ id: first.id, already: true })
  })

  it('coalesces edits of one item into one outbox entry with only the changed fields', async () => {
    await seed('a', 0)
    await writePatchItem(db, 'a', { note: ' hi ' })
    await writePatchItem(db, 'a', { category: '' })
    expect(await db.outbox.count()).toBe(1)
    expect((await db.outbox.toArray())[0]).toMatchObject({ base_version: 1, data: { note: 'hi', category: null } })
    expect((await readWishlist(db, TRIP))[0]).toMatchObject({ note: 'hi', category: null })
  })

  it('moves an item, keeps positions dense and queues only the moved row', async () => {
    await seed('a', 0)
    await seed('b', 1)
    await seed('c', 2)
    await writeMoveItem(db, 'c', 0)
    expect(await ids()).toEqual(['c', 'a', 'b'])
    expect(await positions()).toEqual([0, 1, 2])
    const queued = await db.outbox.toArray()
    expect(queued).toHaveLength(1)
    expect(queued[0]).toMatchObject({ id: 'c', data: { position: 0 } })
  })

  it('clamps a move past the end', async () => {
    await seed('a', 0)
    await seed('b', 1)
    await writeMoveItem(db, 'a', 9)
    expect(await ids()).toEqual(['b', 'a'])
  })

  it('deletes an item as a tombstone, closes the position gap and hides it', async () => {
    await seed('a', 0)
    await seed('b', 1)
    await seed('c', 2)
    await writeDeleteItem(db, 'a')
    expect(await ids()).toEqual(['b', 'c'])
    expect(await positions()).toEqual([0, 1])
    expect((await db.outbox.toArray())[0]).toMatchObject({ id: 'a', deleted: true })
  })

  it('forgets an unsynced item on delete instead of queueing a delete', async () => {
    const id = await writeAddItem(db, TRIP, place('x'))
    await writeDeleteItem(db, id)
    expect(await db.outbox.count()).toBe(0)
    expect(await readWishlist(db, TRIP)).toEqual([])
  })

  it('refuses every write for a viewer and leaves store and outbox untouched', async () => {
    await seed('a', 0)
    await db.memberships.put({ trip_id: TRIP, role: 'viewer' })
    await expect(writeAddItem(db, TRIP, place('n'))).rejects.toBeInstanceOf(ForbiddenError)
    await expect(writePatchItem(db, 'a', { note: 'x' })).rejects.toBeInstanceOf(ForbiddenError)
    await expect(writeMoveItem(db, 'a', 0)).rejects.toBeInstanceOf(ForbiddenError)
    await expect(writeDeleteItem(db, 'a')).rejects.toBeInstanceOf(ForbiddenError)
    expect(await db.outbox.count()).toBe(0)
    expect(await ids()).toEqual(['a'])
    expect(await db.places.get('n')).toBeUndefined()
  })
})
