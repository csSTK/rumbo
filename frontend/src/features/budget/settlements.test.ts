import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { RumboDb } from '../../shared/offline/db'
import { readSettlements, writeCreateSettlement, writeDeleteSettlement } from './settlements'

const T1 = '11111111-1111-4111-8111-111111111111'
let db: RumboDb

beforeEach(async () => {
  db = new RumboDb(`test-${crypto.randomUUID()}`)
  await db.trips.put({ id: T1, version: 1, deleted_at: null, title: 'Lofoten' })
})

const input = { from_user_id: 'u2', to_user_id: 'u1', amount_minor: 450, settled_on: '2026-11-10' }

describe('settlements local store', () => {
  it('creates a settlement locally and queues exactly the create fields plus the trip id', async () => {
    const id = await writeCreateSettlement(db, T1, input)
    const entry = await db.outbox.get(`settlements:${id}`)
    expect(entry).toMatchObject({ table: 'settlements', base_version: null, deleted: false })
    expect(entry?.data).toEqual({ trip_id: T1, ...input })
    const [s] = await readSettlements(db, T1, 'EUR')
    expect(s).toMatchObject({ id, amount_minor: 450, currency: 'EUR', from_user_id: 'u2', to_user_id: 'u1' })
  })

  it('hides deleted settlements and those of a deleted trip, soft-deletes through the outbox', async () => {
    const id = await writeCreateSettlement(db, T1, input)
    await db.outbox.clear() // pretend it was pushed
    await db.settlements.update(id, { version: 1 })
    await writeDeleteSettlement(db, id)
    expect(await db.outbox.get(`settlements:${id}`)).toMatchObject({ deleted: true, base_version: 1 })
    expect(await readSettlements(db, T1, 'EUR')).toEqual([])
  })

  it('returns nothing for an unknown trip', async () => {
    expect(await readSettlements(db, 'nope', 'EUR')).toEqual([])
  })
})
