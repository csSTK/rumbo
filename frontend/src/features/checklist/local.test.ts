import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { RumboDb } from '../../shared/offline/db'
import {
  readChecklist,
  readCopySources,
  writeCopyItems,
  writeAddItem,
  writeAddItems,
  writeAssignItem,
  writeCheckItem,
  writeDeleteItem,
  writeMoveItem,
  writeQuantityItem,
  writeQuantityStep,
  writeRenameItem,
  writeSetPrivate,
} from './local'

const TRIP = 't1'
let db: RumboDb

function row(id: string, position: number, over: Record<string, unknown> = {}) {
  return {
    id, version: 1, deleted_at: null, trip_id: TRIP, title: id, category: null, assignee_user_id: null,
    checked_at: null, checked_by_user_id: null, position, ...over,
  }
}

beforeEach(async () => {
  db = new RumboDb(`checklist-${crypto.randomUUID()}`)
  await db.trips.put({ id: TRIP, version: 1, deleted_at: null, title: 'T' })
})

const ids = async () => (await readChecklist(db, TRIP)).map((i) => i.id)

describe('local checklist writes', () => {
  it('adds an item at the end with a trimmed title and category, queued without a position', async () => {
    await db.checklist_items.put(row('a', 0) as never)
    const id = await writeAddItem(db, TRIP, { title: '  Tent  ', category: ' Gear ' })
    const items = await readChecklist(db, TRIP)
    expect(items.map((i) => i.id)).toEqual(['a', id])
    expect(items[1]).toMatchObject({ title: 'Tent', category: 'Gear', checked_at: null })
    const entry = await db.outbox.get(`checklist_items:${id}`)
    expect(entry?.base_version).toBeNull()
    expect(entry?.data).toMatchObject({ trip_id: TRIP, title: 'Tent', category: 'Gear' })
    expect(entry?.data).not.toHaveProperty('position')
  })

  it('stores an empty category as null and refuses an empty title', async () => {
    await writeAddItem(db, TRIP, { title: 'Map', category: '  ' })
    expect((await readChecklist(db, TRIP))[0].category).toBeNull()
    expect(await writeAddItem(db, TRIP, { title: '   ' })).toBeNull()
    expect(await db.checklist_items.count()).toBe(1)
  })

  it('checks and unchecks: a flag the server stamps, the local row shows who', async () => {
    await db.checklist_items.put(row('a', 0) as never)
    await writeCheckItem(db, 'a', true, 'u1')
    let item = (await readChecklist(db, TRIP))[0]
    expect(item.checked_at).toBeTruthy()
    expect(item.checked_by_user_id).toBe('u1')
    expect((await db.outbox.get('checklist_items:a'))?.data).toEqual({ checked_at: item.checked_at })
    await writeCheckItem(db, 'a', false, 'u1')
    item = (await readChecklist(db, TRIP))[0]
    expect(item).toMatchObject({ checked_at: null, checked_by_user_id: null })
  })

  it('assigns and renames', async () => {
    await db.checklist_items.put(row('a', 0) as never)
    await writeAssignItem(db, 'a', 'u2')
    await writeRenameItem(db, 'a', ' Sleeping bag ')
    expect((await readChecklist(db, TRIP))[0]).toMatchObject({ assignee_user_id: 'u2', title: 'Sleeping bag' })
    await writeAssignItem(db, 'a', null)
    expect((await readChecklist(db, TRIP))[0].assignee_user_id).toBeNull()
  })

  it('moves an item: the others shift locally, only the moved row is queued', async () => {
    await db.checklist_items.bulkPut([row('a', 0), row('b', 1), row('c', 2)] as never)
    await writeMoveItem(db, 'c', 0)
    expect(await ids()).toEqual(['c', 'a', 'b'])
    expect((await db.outbox.toArray()).map((e) => e.key)).toEqual(['checklist_items:c'])
    expect((await db.outbox.get('checklist_items:c'))?.data).toEqual({ position: 0 })
    await writeMoveItem(db, 'c', 2)
    expect(await ids()).toEqual(['a', 'b', 'c'])
  })

  it('deletes with a tombstone that readers hide', async () => {
    await db.checklist_items.bulkPut([row('a', 0), row('b', 1)] as never)
    await writeDeleteItem(db, 'a')
    expect(await ids()).toEqual(['b'])
    expect((await db.outbox.get('checklist_items:a'))?.deleted).toBe(true)
  })

  it('hides items of a deleted trip', async () => {
    await db.checklist_items.put(row('a', 0) as never)
    await db.trips.update(TRIP, { deleted_at: '2026-01-01T00:00:00Z' })
    expect(await ids()).toEqual([])
  })

  it('reads a missing quantity as null and keeps a stored one', async () => {
    await db.checklist_items.bulkPut([row('a', 0), row('b', 1, { quantity: 3 })] as never)
    expect((await readChecklist(db, TRIP)).map((i) => i.quantity)).toEqual([null, 3])
  })

  it('queues a quantity change, clamped to 1..999, and updates the local row', async () => {
    await db.checklist_items.put(row('a', 0) as never)
    await writeQuantityItem(db, 'a', 2)
    expect((await readChecklist(db, TRIP))[0].quantity).toBe(2)
    expect((await db.outbox.get('checklist_items:a'))?.data).toMatchObject({ quantity: 2 })
    await writeQuantityItem(db, 'a', 5000)
    expect((await db.outbox.get('checklist_items:a'))?.data.quantity).toBe(999)
  })

  it('clears the quantity with an explicit null', async () => {
    await db.checklist_items.put(row('a', 0, { quantity: 4 }) as never)
    await writeQuantityItem(db, 'a', null)
    expect((await readChecklist(db, TRIP))[0].quantity).toBeNull()
    const data = (await db.outbox.get('checklist_items:a'))?.data
    expect(data).toHaveProperty('quantity', null)
  })

  it('applies two steps started before either is stored', async () => {
    await db.checklist_items.put(row('a', 0, { quantity: 2 }) as never)
    await Promise.all([writeQuantityStep(db, 'a', 1), writeQuantityStep(db, 'a', 1)])
    expect((await readChecklist(db, TRIP))[0].quantity).toBe(4)
    await Promise.all([writeQuantityStep(db, 'a', -1), writeQuantityStep(db, 'a', -1), writeQuantityStep(db, 'a', -1), writeQuantityStep(db, 'a', -1)])
    expect((await readChecklist(db, TRIP))[0].quantity).toBeNull()
  })

  it('does not send a quantity when other fields change', async () => {
    await db.checklist_items.put(row('a', 0, { quantity: 4 }) as never)
    await writeAssignItem(db, 'a', 'u1')
    expect((await db.outbox.get('checklist_items:a'))?.data).not.toHaveProperty('quantity')
  })
})

describe('copying items from another trip', () => {
  const OTHER = 't2'
  const put = (tripId: string, id: string, position: number, over: Record<string, unknown> = {}) =>
    db.checklist_items.put(row(id, position, { trip_id: tripId, ...over }) as never)

  beforeEach(async () => {
    await db.trips.put({ id: OTHER, version: 1, deleted_at: null, title: 'Alps' })
  })

  it('lists my other trips that have items with their counts, not this trip or empty or deleted ones', async () => {
    await db.trips.put({ id: 't3', version: 1, deleted_at: null, title: 'Empty' })
    await db.trips.put({ id: 't4', version: 1, deleted_at: '2026-11-01T00:00:00Z', title: 'Gone' })
    await put(TRIP, 'own', 0)
    await put(OTHER, 'a', 0)
    await put(OTHER, 'b', 1)
    await put(OTHER, 'c', 2, { deleted_at: '2026-11-01T00:00:00Z' })
    await put('t4', 'd', 0)
    expect(await readCopySources(db, TRIP)).toEqual([{ id: OTHER, title: 'Alps', count: 2 }])
  })

  // The local store holds only the trips I am a member of, so 'every trip I'm a member of' is 'every live trip with items'.
  it('offers my trips as owner, editor and viewer, but not the current or a deleted trip', async () => {
    for (const [id, role] of [['owned', 'owner'], ['edited', 'editor'], ['viewed', 'viewer']] as const) {
      await db.trips.put({ id, version: 1, deleted_at: null, title: id[0].toUpperCase() + id.slice(1) })
      await db.memberships.put({ trip_id: id, role })
      await put(id, `${id}-1`, 0)
    }
    await db.trips.put({ id: 'gone', version: 1, deleted_at: '2026-11-01T00:00:00Z', title: 'Gone' })
    await db.memberships.put({ trip_id: 'gone', role: 'owner' })
    await put('gone', 'gone-1', 0)
    await db.memberships.put({ trip_id: TRIP, role: 'owner' })
    await put(TRIP, 'own', 0)
    expect(await readCopySources(db, TRIP)).toEqual([
      { id: 'edited', title: 'Edited', count: 1 },
      { id: 'owned', title: 'Owned', count: 1 },
      { id: 'viewed', title: 'Viewed', count: 1 },
    ])
  })

  it('copies title, category and quantity as unchecked, unassigned items appended in order', async () => {
    await put(TRIP, 'own', 0, { title: 'Own' })
    await put(OTHER, 'a', 0, { title: 'Tent', category: 'Gear', quantity: 2, checked_at: 'x', checked_by_user_id: 'u1', assignee_user_id: 'u2' })
    await put(OTHER, 'b', 1, { title: 'Stove' })
    expect(await writeCopyItems(db, OTHER, TRIP)).toBe(2)
    const items = await readChecklist(db, TRIP)
    expect(items.map((i) => i.title)).toEqual(['Own', 'Tent', 'Stove'])
    expect(items[1]).toMatchObject({ category: 'Gear', quantity: 2, checked_at: null, assignee_user_id: null })
    expect(items[2].quantity).toBeNull()
    // The outbox is keyed by random id, so order the entries by the local list position.
    const queued = (await db.outbox.toArray()).filter((e) => e.table === 'checklist_items')
    expect(queued).toHaveLength(2)
    queued.sort((a, b) => items.findIndex((i) => i.id === a.id) - items.findIndex((i) => i.id === b.id))
    expect(queued[0].data).toEqual({ trip_id: TRIP, title: 'Tent', category: 'Gear', quantity: 2, position: 1 })
    expect(queued[1].data).toMatchObject({ title: 'Stove', position: 2 })
    expect(queued[0].data).not.toHaveProperty('assignee_user_id')
  })

  it('skips titles already on the list, case-insensitively, and duplicates within the source', async () => {
    await put(TRIP, 'own', 0, { title: 'tent' })
    await put(OTHER, 'a', 0, { title: ' TENT ' })
    await put(OTHER, 'b', 1, { title: 'Stove' })
    await put(OTHER, 'c', 2, { title: 'stove' })
    expect(await writeCopyItems(db, OTHER, TRIP)).toBe(1)
    expect((await readChecklist(db, TRIP)).map((i) => i.title)).toEqual(['tent', 'Stove'])
  })

  it('dedupes like the server: NFKC, casefold (ss), collapsed whitespace', async () => {
    await put(TRIP, 'own', 0, { title: 'Sonnencreme 50' })
    await put(TRIP, 'own2', 1, { title: 'Straße' })
    await put(OTHER, 'a', 0, { title: 'Sonnencreme   50' })
    await put(OTHER, 'b', 1, { title: 'STRASSE' })
    await put(OTHER, 'c', 2, { title: 'ＴＥＮＴ' })
    await put(OTHER, 'd', 3, { title: 'tent' })
    expect(await writeCopyItems(db, OTHER, TRIP)).toBe(1)
    expect((await readChecklist(db, TRIP)).map((i) => i.title)).toEqual(['Sonnencreme 50', 'Straße', 'ＴＥＮＴ'])
  })

  it('adds nothing when everything is already there', async () => {
    await put(TRIP, 'own', 0, { title: 'Tent' })
    await put(OTHER, 'a', 0, { title: 'Tent' })
    expect(await writeCopyItems(db, OTHER, TRIP)).toBe(0)
    expect(await db.outbox.count()).toBe(0)
  })

  it('does not copy deleted items or from the same trip', async () => {
    await put(OTHER, 'a', 0, { title: 'Tent', deleted_at: '2026-11-01T00:00:00Z' })
    expect(await writeCopyItems(db, OTHER, TRIP)).toBe(0)
    await put(TRIP, 'own', 0)
    expect(await writeCopyItems(db, TRIP, TRIP)).toBe(0)
  })

  it('queues every copied create with its list position so a push converges on the source order', async () => {
    await put(OTHER, 'a', 0, { title: 'Tent' })
    await put(OTHER, 'b', 1, { title: 'Stove' })
    await put(OTHER, 'c', 2, { title: 'Torch' })
    await writeCopyItems(db, OTHER, TRIP)
    const queued = (await db.outbox.toArray()).filter((e) => e.table === 'checklist_items')
    const pushed = queued.sort((x, y) => (x.data.position as number) - (y.data.position as number))
    expect(pushed.map((e) => [e.data.title, e.data.position])).toEqual([['Tent', 0], ['Stove', 1], ['Torch', 2]])
  })

  describe('writeAddItems', () => {
    it('adds several items at the end, queued with explicit increasing positions', async () => {
      await db.checklist_items.put(row('a', 0) as never)
      const added = await writeAddItems(db, TRIP, [
        { title: 'Tent', category: 'Gear', quantity: 2 },
        { title: 'Stove' },
        { title: 'Torch', category: null, quantity: null },
      ])
      expect(added).toBe(3)
      expect((await readChecklist(db, TRIP)).map((i) => [i.title, i.position])).toEqual([['a', 0], ['Tent', 1], ['Stove', 2], ['Torch', 3]])
      const queued = (await db.outbox.toArray()).filter((e) => e.table === 'checklist_items')
      const pushed = queued.sort((x, y) => (x.data.position as number) - (y.data.position as number))
      expect(pushed.map((e) => [e.data.title, e.data.position])).toEqual([['Tent', 1], ['Stove', 2], ['Torch', 3]])
      expect(pushed[0].data).toMatchObject({ category: 'Gear', quantity: 2 })
    })

    it('skips blank titles and titles already on the list or repeated, case-insensitively', async () => {
      await db.checklist_items.put(row('own', 0, { title: 'Tent' }) as never)
      const added = await writeAddItems(db, TRIP, [{ title: ' tent ' }, { title: '  ' }, { title: 'Stove' }, { title: 'STOVE' }])
      expect(added).toBe(1)
      expect((await readChecklist(db, TRIP)).map((i) => i.title)).toEqual(['Tent', 'Stove'])
    })

    it('queues nothing for an empty selection', async () => {
      expect(await writeAddItems(db, TRIP, [])).toBe(0)
      expect(await db.outbox.count()).toBe(0)
    })
  })
})

describe('private items', () => {
  const ME = 'u1'

  it('adds an item assigned to me, sending the assignee', async () => {
    const id = await writeAddItem(db, TRIP, { title: 'Tent', assignToMe: true }, ME)
    expect((await readChecklist(db, TRIP))[0]).toMatchObject({ assignee_user_id: ME, private_user_id: null })
    expect((await db.outbox.get(`checklist_items:${id}`))?.data).toMatchObject({ assignee_user_id: ME })
    expect((await db.outbox.get(`checklist_items:${id}`))?.data).not.toHaveProperty('private')
  })

  it('adds a private item: local owner and assignee are me, only private: true is sent', async () => {
    const id = await writeAddItem(db, TRIP, { title: 'Meds', private: true }, ME)
    expect((await readChecklist(db, TRIP))[0]).toMatchObject({ assignee_user_id: ME, private_user_id: ME })
    const data = (await db.outbox.get(`checklist_items:${id}`))?.data
    expect(data).toMatchObject({ private: true })
    expect(data).not.toHaveProperty('assignee_user_id')
    expect(data).not.toHaveProperty('private_user_id')
  })

  it('refuses a private item without a known user', async () => {
    expect(await writeAddItem(db, TRIP, { title: 'Meds', private: true }, null)).toBeNull()
    expect(await db.checklist_items.count()).toBe(0)
  })

  it('toggles private on and off; sharing again keeps the assignee', async () => {
    await db.checklist_items.put(row('a', 0) as never)
    await writeSetPrivate(db, 'a', true, ME)
    expect((await readChecklist(db, TRIP))[0]).toMatchObject({ private_user_id: ME, assignee_user_id: ME })
    expect((await db.outbox.get('checklist_items:a'))?.data).toEqual({ private: true })
    await writeSetPrivate(db, 'a', false, ME)
    expect((await readChecklist(db, TRIP))[0]).toMatchObject({ private_user_id: null, assignee_user_id: ME })
    expect((await db.outbox.get('checklist_items:a'))?.data).toEqual({ private: false })
  })

  it('does not let anyone but the owner share a private item', async () => {
    await db.checklist_items.put(row('a', 0, { private_user_id: 'u2', assignee_user_id: 'u2' }) as never)
    await writeSetPrivate(db, 'a', false, ME)
    expect(await db.outbox.count()).toBe(0)
  })

  it('keeps a private item assigned to its owner (assign is a no-op)', async () => {
    await db.checklist_items.put(row('a', 0, { private_user_id: ME, assignee_user_id: ME }) as never)
    await writeAssignItem(db, 'a', null)
    expect(await db.outbox.count()).toBe(0)
  })

  it('lets a viewer add, check and delete their own private item locally', async () => {
    const id = (await writeAddItem(db, TRIP, { title: 'Pills', private: true }, ME)) as string
    await writeCheckItem(db, id, true, ME)
    expect((await readChecklist(db, TRIP))[0].checked_at).toBeTruthy()
    await writeDeleteItem(db, id)
    expect(await readChecklist(db, TRIP)).toEqual([])
  })

  it('copies my own private items as private and shared ones as shared', async () => {
    const put = (id: string, position: number, over: Record<string, unknown>) =>
      db.checklist_items.put(row(id, position, { trip_id: 'other', ...over }) as never)
    await db.trips.put({ id: 'other', version: 1, deleted_at: null, title: 'O' })
    await put('a', 0, { title: 'Shared tent' })
    await put('b', 1, { title: 'My pills', private_user_id: ME, assignee_user_id: ME })
    expect(await writeCopyItems(db, 'other', TRIP, ME)).toBe(2)
    const items = await readChecklist(db, TRIP)
    expect(items.find((i) => i.title === 'Shared tent')).toMatchObject({ private_user_id: null, assignee_user_id: null })
    expect(items.find((i) => i.title === 'My pills')).toMatchObject({ private_user_id: ME, assignee_user_id: ME })
    const queued = await db.outbox.toArray()
    expect(queued.find((e) => e.data.title === 'My pills')?.data).toMatchObject({ private: true })
    expect(queued.find((e) => e.data.title === 'Shared tent')?.data).not.toHaveProperty('private')
  })

  it('hides a blank tombstone (even for an id never seen) and orders across position gaps', async () => {
    await db.checklist_items.bulkPut([
      row('a', 0),
      row('gone', 1, { deleted_at: '2026-11-01T00:00:00Z', title: '' }),
      row('b', 5),
    ] as never)
    expect(await ids()).toEqual(['a', 'b'])
    const id = await writeAddItem(db, TRIP, { title: 'c' })
    expect((await db.checklist_items.get(id as string))?.position).toBe(6)
  })

  it('moves across position gaps using the real position values', async () => {
    await db.checklist_items.bulkPut([row('a', 0), row('b', 3), row('c', 7)] as never)
    await writeMoveItem(db, 'c', 0)
    expect(await ids()).toEqual(['c', 'a', 'b'])
    expect((await db.outbox.get('checklist_items:c'))?.data).toEqual({ position: 0 })
    expect((await db.checklist_items.get('a'))?.position).toBe(3)
    expect((await db.checklist_items.get('b'))?.position).toBe(7)
  })
})

describe('separate position spaces', () => {
  const ME = 'u1'
  const mineRow = (id: string, position: number) =>
    row(id, position, { private_user_id: ME, assignee_user_id: ME })

  it('lists shared items first, then my private ones, each in its own order', async () => {
    await db.checklist_items.bulkPut([mineRow('p0', 0), row('s0', 0), mineRow('p1', 1), row('s1', 1)] as never)
    expect(await ids()).toEqual(['s0', 's1', 'p0', 'p1'])
  })

  it('appends a new item at the end of its own space', async () => {
    await db.checklist_items.bulkPut([row('s0', 0), row('s1', 1), mineRow('p0', 0)] as never)
    const priv = (await writeAddItem(db, TRIP, { title: 'Meds', private: true }, ME)) as string
    const shared = (await writeAddItem(db, TRIP, { title: 'Tent' }, ME)) as string
    expect((await db.checklist_items.get(priv))?.position).toBe(1)
    expect((await db.checklist_items.get(shared))?.position).toBe(2)
  })

  it('moves an item within its own space and sends its space-relative position', async () => {
    await db.checklist_items.bulkPut([row('s0', 0), row('s1', 1), mineRow('p0', 0), mineRow('p1', 1)] as never)
    // merged list index 3 = after p1, i.e. last of the private space; move p1 to the top of it
    await writeMoveItem(db, 'p1', 2)
    expect(await ids()).toEqual(['s0', 's1', 'p1', 'p0'])
    expect((await db.outbox.get('checklist_items:p1'))?.data).toEqual({ position: 0 })
    expect((await db.checklist_items.get('s0'))?.position).toBe(0)
    expect((await db.checklist_items.get('s1'))?.position).toBe(1)
  })

  it('puts a toggled item at the end of the new space and closes up the old one', async () => {
    await db.checklist_items.bulkPut([row('s0', 0), row('s1', 1), row('s2', 2), mineRow('p0', 0)] as never)
    await writeSetPrivate(db, 's1', true, ME)
    expect((await db.checklist_items.get('s1'))?.position).toBe(1)
    expect((await db.checklist_items.get('s2'))?.position).toBe(1)
    await writeSetPrivate(db, 'p0', false, ME)
    expect((await db.checklist_items.get('p0'))?.position).toBe(2)
    expect((await db.checklist_items.get('s1'))?.position).toBe(0)
  })

  it('gives an item shared again the last shared position, offline and after the server renumbered its siblings', async () => {
    await db.checklist_items.bulkPut([row('a', 0), row('b', 1), mineRow('p', 0)] as never)
    await writeSetPrivate(db, 'a', true, ME)
    expect(await ids()).toEqual(['b', 'p', 'a'])
    expect(await db.checklist_items.bulkGet(['a', 'b', 'p']).then((r) => r.map((x) => x?.position))).toEqual([1, 0, 0])
    await writeSetPrivate(db, 'a', false, ME)
    expect(await ids()).toEqual(['b', 'a', 'p'])
    expect(await db.checklist_items.bulkGet(['a', 'b', 'p']).then((r) => r.map((x) => x?.position))).toEqual([1, 0, 0])
    // Sync answer: the server's renumber is the same, so applying it changes nothing.
    await db.checklist_items.update('b', { position: 0, version: 2 })
    await db.checklist_items.update('a', { position: 1, version: 3 })
    expect(await ids()).toEqual(['b', 'a', 'p'])
  })
})
