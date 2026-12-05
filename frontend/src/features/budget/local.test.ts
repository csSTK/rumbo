import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { RumboDb } from '../../shared/offline/db'
import { bookingExpenseInput, readBookingExpense, readExpenses, writeCreateExpense, writeCreateExpenseFromBooking, writeDeleteExpense, writeUpdateExpense } from './local'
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

describe('expense from a booking', () => {
  const B1 = '22222222-2222-4222-8222-222222222222'
  const booking = {
    id: B1, type: 'train', provider: 'Renfe', price_minor: 4550, currency: 'EUR', starts_at: '2026-11-10T22:30:00Z',
    timezone: 'Europe/Madrid', traveller_ids: [] as string[],
  }
  const ctx = { meId: 'u1', tripStart: '2026-11-10', participantIds: null as string[] | null }

  it('mirrors the server rules: amount, category, local date, payer, note, booking link', () => {
    expect(bookingExpenseInput(booking, ctx)).toEqual({
      day_id: null, booking_id: B1, paid_by_user_id: 'u1', category: 'transport', amount_minor: 4550, currency: 'EUR',
      spent_on: '2026-11-10', note: 'Renfe', split_method: 'equal', shares: [],
    })
    // 22:30 UTC is already the next day in Madrid
    expect(bookingExpenseInput({ ...booking, starts_at: '2026-11-10T23:30:00Z' }, ctx)?.spent_on).toBe('2026-11-11')
    expect(bookingExpenseInput({ ...booking, timezone: null, starts_at: '2026-11-10T23:30:00Z' }, ctx)?.spent_on).toBe('2026-11-10')
  })

  it('maps types to categories like the server', () => {
    const cat = (type: string) => bookingExpenseInput({ ...booking, type }, ctx)?.category
    expect([cat('accommodation'), cat('campsite'), cat('flight'), cat('car_rental'), cat('activity'), cat('other')]).toEqual([
      'accommodation', 'accommodation', 'transport', 'transport', 'activities', 'other',
    ])
  })

  it('splits among the travellers, else the participants of the day, else everyone', () => {
    expect(bookingExpenseInput({ ...booking, traveller_ids: ['u2', 'u1'] }, { ...ctx, participantIds: ['u1'] })?.shares).toEqual([{ user_id: 'u2' }, { user_id: 'u1' }])
    expect(bookingExpenseInput(booking, { ...ctx, participantIds: ['u1', 'u3'] })?.shares).toEqual([{ user_id: 'u1' }, { user_id: 'u3' }])
    expect(bookingExpenseInput(booking, { ...ctx, participantIds: [] })?.shares).toEqual([])
  })

  it('uses the trip start, else today, without a start time, and nothing without a price or payer', () => {
    expect(bookingExpenseInput({ ...booking, starts_at: null }, ctx)?.spent_on).toBe('2026-11-10')
    expect(bookingExpenseInput({ ...booking, starts_at: null }, { ...ctx, tripStart: null })?.spent_on).toBe(new Date().toISOString().slice(0, 10))
    expect(bookingExpenseInput({ ...booking, price_minor: null }, ctx)).toBeNull()
    expect(bookingExpenseInput({ ...booking, currency: null }, ctx)).toBeNull()
    expect(bookingExpenseInput(booking, { ...ctx, meId: undefined })).toBeNull()
  })

  it('queues one expense with the booking link and creates no second one on a double tap', async () => {
    const input = bookingExpenseInput(booking, ctx)!
    const [a, b] = await Promise.all([writeCreateExpenseFromBooking(db, T1, input), writeCreateExpenseFromBooking(db, T1, input)])
    expect([a, b].filter((x) => x !== null)).toHaveLength(1)
    expect(await writeCreateExpenseFromBooking(db, T1, input)).toBeNull()
    expect(await db.expenses.count()).toBe(1)
    expect(await db.outbox.count()).toBe(1)
    expect((await db.outbox.toArray())[0].data).toEqual({ trip_id: T1, ...input })
    expect(await readBookingExpense(db, B1)).toBe(a ?? b)
  })

  it('does not count a deleted expense and allows a new one after it', async () => {
    const input = bookingExpenseInput(booking, ctx)!
    await db.expenses.put({ id: 'old', version: 3, deleted_at: 'x', ...input, trip_id: T1 })
    expect(await readBookingExpense(db, B1)).toBeNull()
    expect(await writeCreateExpenseFromBooking(db, T1, input)).not.toBeNull()
  })

  it('sees an expense that is synced (not in the outbox)', async () => {
    const input = bookingExpenseInput(booking, ctx)!
    await db.expenses.put({ id: 'synced', version: 3, deleted_at: null, ...input, trip_id: T1 })
    expect(await writeCreateExpenseFromBooking(db, T1, input)).toBeNull()
    expect(await db.outbox.count()).toBe(0)
  })
})
