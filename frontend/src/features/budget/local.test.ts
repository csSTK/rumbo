import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { RumboDb } from '../../shared/offline/db'
import { readExpenses, writeCreateExpense, writeDeleteExpense, writeUpdateExpense } from './local'
import type { ExpenseInput } from './api'

const T1 = '11111111-1111-4111-8111-111111111111'
let db: RumboDb

beforeEach(async () => {
  db = new RumboDb(`test-${crypto.randomUUID()}`)
  await db.trips.put({ id: T1, version: 1, deleted_at: null, title: 'Lofoten' })
})

const input: ExpenseInput = {
  day_id: null, booking_id: null, paid_by_user_id: 'u1', category: 'food', amount_minor: 1250, currency: 'EUR',
  spent_on: '2026-11-10', note: 'Dinner', split_method: 'equal', shares: [{ user_id: 'u1' }, { user_id: 'u2' }],
}

describe('expenses local store', () => {
  it('creates an expense locally and queues exactly the create fields plus the trip id', async () => {
    const id = await writeCreateExpense(db, T1, input)
    const entry = await db.outbox.get(`expenses:${id}`)
    expect(entry).toMatchObject({ table: 'expenses', base_version: null, deleted: false })
    expect(entry?.data).toEqual({ trip_id: T1, ...input })
    const [e] = await readExpenses(db, T1, 'EUR')
    expect(e).toMatchObject({ id, amount_minor: 1250, amount_trip_minor: 1250, category: 'food' })
  })

  it('has no trip-currency amount for a foreign currency until the server converts it', async () => {
    await writeCreateExpense(db, T1, { ...input, currency: 'NOK' })
    const [e] = await readExpenses(db, T1, 'EUR')
    expect(e.amount_trip_minor).toBeNull()
  })

  it('prefers the converted amount of a synced row', async () => {
    await db.expenses.put({
      id: 'x', version: 2, deleted_at: null, ...input, trip_id: T1, currency: 'NOK', amount_trip_minor: 110, fx_rate: '0.088',
      shares: [{ user_id: 'u1', share_minor: 55, weight: null }, { user_id: 'u2', share_minor: 55, weight: null }],
    })
    const [e] = await readExpenses(db, T1, 'EUR')
    expect(e.amount_trip_minor).toBe(110)
    expect(e.shares[0].share_minor).toBe(55)
  })

  it('hides tombstones and expenses of deleted trips, and delete queues a tombstone', async () => {
    const a = await writeCreateExpense(db, T1, input)
    await db.expenses.put({ id: 'gone', version: 1, deleted_at: 'x', ...input, trip_id: T1 })
    expect((await readExpenses(db, T1, 'EUR')).map((e) => e.id)).toEqual([a])
    await db.outbox.clear()
    await db.expenses.put({ id: 'synced', version: 3, deleted_at: null, ...input, trip_id: T1 })
    await writeDeleteExpense(db, 'synced')
    expect(await db.outbox.get('expenses:synced')).toMatchObject({ deleted: true, base_version: 3 })
    expect((await readExpenses(db, T1, 'EUR')).map((e) => e.id)).toEqual([a])
    await db.trips.update(T1, { deleted_at: 'x' })
    expect(await readExpenses(db, T1, 'EUR')).toEqual([])
  })
})

describe('updating an expense locally', () => {
  const synced = { id: 'x', version: 3, deleted_at: null, ...input, trip_id: T1, amount_trip_minor: 1250, fx_rate: '1' }

  it('queues only the given fields against the synced version and applies them locally', async () => {
    await db.expenses.put(synced)
    await writeUpdateExpense(db, 'x', { amount_minor: 2000, note: 'Lunch' })
    expect(await db.outbox.get('expenses:x')).toMatchObject({
      base_version: 3, deleted: false, data: { amount_minor: 2000, note: 'Lunch' },
    })
    const [e] = await readExpenses(db, T1, 'EUR')
    expect(e).toMatchObject({ amount_minor: 2000, note: 'Lunch', category: 'food' })
  })

  it('drops the stale converted amount until the server converts again', async () => {
    await db.expenses.put({ ...synced, currency: 'NOK', amount_trip_minor: 110 })
    await writeUpdateExpense(db, 'x', { amount_minor: 3000 })
    const [e] = await readExpenses(db, T1, 'EUR')
    expect(e.amount_trip_minor).toBeNull()
    expect((await db.outbox.get('expenses:x'))?.data).not.toHaveProperty('amount_trip_minor')
  })

  it('keeps the converted amount for a note-only edit', async () => {
    await db.expenses.put({ ...synced, currency: 'NOK', amount_trip_minor: 110, fx_rate: '0.088' })
    await writeUpdateExpense(db, 'x', { note: 'Lunch' })
    const [e] = await readExpenses(db, T1, 'EUR')
    expect(e).toMatchObject({ note: 'Lunch', amount_trip_minor: 110, fx_rate: '0.088' })
  })

  it.each([
    ['currency', { currency: 'NOK' }],
    ['spent_on', { spent_on: '2026-11-11' }],
    ['paid_by_user_id', { paid_by_user_id: 'u2' }],
    ['split_method', { split_method: 'exact' as const }],
    ['shares', { shares: [{ user_id: 'u1', share_minor: 1000 }] }],
  ])('drops the converted amount when %s changes', async (_field, changes) => {
    await db.expenses.put({ ...synced, currency: 'NOK', amount_trip_minor: 110, fx_rate: '0.088' })
    await writeUpdateExpense(db, 'x', changes)
    const [e] = await readExpenses(db, T1, 'EUR')
    expect(e.amount_trip_minor).toBeNull()
    expect(e.fx_rate).toBeNull()
  })

  it('shows the new amount in the trip currency right away', async () => {
    await db.expenses.put(synced)
    await writeUpdateExpense(db, 'x', { amount_minor: 2000 })
    const [e] = await readExpenses(db, T1, 'EUR')
    expect(e.amount_trip_minor).toBe(2000)
  })

  it('does nothing for an unknown expense', async () => {
    await writeUpdateExpense(db, 'nope', { note: 'x' })
    expect(await db.outbox.count()).toBe(0)
  })
})
