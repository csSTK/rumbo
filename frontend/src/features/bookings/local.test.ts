import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { RumboDb } from '../../shared/offline/db'
import { changedBookingColumns, readBooking, readBookings, writeCreateBooking, writeDeleteBooking, writePatchBooking } from './local'

const T1 = '11111111-1111-4111-8111-111111111111'
let db: RumboDb

beforeEach(async () => {
  db = new RumboDb(`test-${crypto.randomUUID()}`)
  await db.trips.put({ id: T1, version: 1, deleted_at: null, title: 'Lofoten' })
})

const input = {
  type: 'train' as const,
  stop_id: null,
  provider: 'Renfe',
  confirmation_code: 'ABC123',
  starts_at: '2026-11-10T08:00:00.000Z',
  ends_at: null,
  price_minor: 4550,
  currency: 'EUR',
  details: { seat: '12A' },
}

describe('bookings local store', () => {
  it('reads rows pulled before travellers existed as for everyone, and keeps stored traveller ids', async () => {
    await db.bookings.put({ id: 'old', version: 1, deleted_at: null, trip_id: T1, type: 'train' } as never)
    await db.bookings.put({ id: 'new', version: 1, deleted_at: null, trip_id: T1, type: 'train', traveller_ids: ['u1'] } as never)
    expect((await readBooking(db, 'old'))?.traveller_ids).toEqual([])
    expect((await readBooking(db, 'new'))?.traveller_ids).toEqual(['u1'])
  })

  it('queues create and patch with traveller_ids', async () => {
    const id = await writeCreateBooking(db, T1, { ...input, traveller_ids: ['u1', 'u2'] })
    const [created] = await db.outbox.where('table').equals('bookings').toArray()
    expect(created.data).toMatchObject({ traveller_ids: ['u1', 'u2'] })
    await db.bookings.put({ id, version: 1, deleted_at: null, trip_id: T1, type: 'train' } as never)
    await writePatchBooking(db, id, { traveller_ids: [] })
    const [patched] = await db.outbox.where('table').equals('bookings').toArray()
    expect(patched.data).toMatchObject({ traveller_ids: [] })
  })

  it('creates a booking locally and queues it with the trip id', async () => {
    const id = await writeCreateBooking(db, T1, input)
    const list = await readBookings(db, T1)
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ id, trip_id: T1, provider: 'Renfe', has_attachment: false, source: 'manual' })
    const entry = await db.outbox.get(`bookings:${id}`)
    expect(entry).toMatchObject({ table: 'bookings', base_version: null, deleted: false })
    expect(entry?.data).toMatchObject({ trip_id: T1, type: 'train', price_minor: 4550, details: { seat: '12A' } })
  })

  it('sorts by start time, undated last, and hides tombstones and deleted trips', async () => {
    const a = await writeCreateBooking(db, T1, { ...input, starts_at: '2026-11-11T08:00:00.000Z' })
    const b = await writeCreateBooking(db, T1, { ...input, starts_at: '2026-11-10T08:00:00.000Z' })
    const c = await writeCreateBooking(db, T1, { ...input, starts_at: null })
    expect((await readBookings(db, T1)).map((x) => x.id)).toEqual([b, a, c])
    await db.bookings.update(a, { version: 2, deleted_at: '2026-11-09T10:00:00Z' })
    expect((await readBookings(db, T1)).map((x) => x.id)).toEqual([b, c])
    await db.trips.update(T1, { deleted_at: '2026-11-09T10:00:00Z' })
    expect(await readBookings(db, T1)).toEqual([])
  })

  it('patches fields and keeps the first base version', async () => {
    const id = await writeCreateBooking(db, T1, input)
    await db.outbox.clear()
    await db.bookings.update(id, { version: 3 })
    await writePatchBooking(db, id, { provider: 'Iryo', details: { seat: '1B' } })
    expect(await readBooking(db, id)).toMatchObject({ provider: 'Iryo', details: { seat: '1B' }, confirmation_code: 'ABC123' })
    expect(await db.outbox.get(`bookings:${id}`)).toMatchObject({ base_version: 3, data: { provider: 'Iryo' } })
  })

  it('deleting a never-synced booking forgets it; a synced one becomes a tombstone', async () => {
    const id = await writeCreateBooking(db, T1, input)
    await writeDeleteBooking(db, id)
    expect(await db.outbox.get(`bookings:${id}`)).toBeUndefined()
    expect(await readBooking(db, id)).toBeNull()

    await db.bookings.put({ id: 'b2', version: 2, deleted_at: null, trip_id: T1, type: 'bus', details: {}, has_attachment: false, source: 'manual' })
    await writeDeleteBooking(db, 'b2')
    expect(await db.outbox.get('bookings:b2')).toMatchObject({ deleted: true, base_version: 2 })
    expect(await readBooking(db, 'b2')).toBeNull()
  })
})

describe('changedBookingColumns', () => {
  const opened = { ...input, id: 'b', version: 1, trip_id: T1, details: { seat: '12A', coach: '3' } } as never

  it('does not send details whose keys only differ in order', () => {
    expect(changedBookingColumns(opened, { ...input, provider: 'Iryo', details: { coach: '3', seat: '12A' } })).toEqual({ provider: 'Iryo' })
  })

  it('sends details when a value changed', () => {
    expect(changedBookingColumns(opened, { details: { coach: '4', seat: '12A' } })).toEqual({ details: { coach: '4', seat: '12A' } })
  })

  it('sends a picked zone for a booking without a stored zone even when the instants stay equal', () => {
    const noZone = { ...(opened as object), timezone: null } as never
    const other = Intl.DateTimeFormat().resolvedOptions().timeZone === 'Asia/Tokyo' ? 'Europe/Lisbon' : 'Asia/Tokyo'
    expect(changedBookingColumns(noZone, { timezone: other })).toEqual({ timezone: other })
  })

  it('sends nothing for a booking without a stored zone while the form still shows the device zone', () => {
    const noZone = { ...(opened as object), timezone: null } as never
    expect(changedBookingColumns(noZone, { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone })).toEqual({})
  })
})
