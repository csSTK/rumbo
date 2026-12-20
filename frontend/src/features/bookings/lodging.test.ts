import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '../../shared/offline/db'
import type { Day } from '../trips/api'
import { readDays, readLodgings } from '../trips/local'
import { seedItinerary } from '../trips/testSeed'
import type { Booking } from './api'
import { isLodgingBooking, linkedLodging, lodgingDays, takenBy, writeUseAsLodging } from './lodging'

const T = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const d = (id: string, position: number, lodging: string | null = null) => ({ id, position, lodging_id: lodging }) as unknown as Day
const DAYS = [d('d1', 0), d('d2', 1), d('d3', 2), d('d4', 3)] // 2026-12-01 .. 04
const b = (starts_at: string | null, ends_at: string | null) => ({ starts_at, ends_at }) as Pick<Booking, 'starts_at' | 'ends_at'>
const ids = (x: Day[]) => x.map((y) => y.id)

describe('lodgingDays', () => {
  it('covers check-in date up to, not including, check-out date', () => {
    expect(ids(lodgingDays(b('2026-12-01T15:00:00Z', '2026-12-03T10:00:00Z'), '2026-12-01', DAYS, 'UTC'))).toEqual(['d1', 'd2'])
  })
  it('is empty without a trip start date', () => {
    expect(lodgingDays(b('2026-12-01T15:00:00Z', '2026-12-03T10:00:00Z'), null, DAYS, 'UTC')).toEqual([])
  })
  it('is empty without check-in, check-out or a night', () => {
    expect(lodgingDays(b(null, '2026-12-03T10:00:00Z'), '2026-12-01', DAYS, 'UTC')).toEqual([])
    expect(lodgingDays(b('2026-12-01T15:00:00Z', null), '2026-12-01', DAYS, 'UTC')).toEqual([])
    expect(lodgingDays(b('2026-12-01T09:00:00Z', '2026-12-01T20:00:00Z'), '2026-12-01', DAYS, 'UTC')).toEqual([])
  })
  it('keeps only the overlapping days when the booking reaches outside the trip', () => {
    expect(ids(lodgingDays(b('2026-11-29T15:00:00Z', '2026-12-02T10:00:00Z'), '2026-12-01', DAYS, 'UTC'))).toEqual(['d1'])
    expect(ids(lodgingDays(b('2026-12-03T15:00:00Z', '2026-12-09T10:00:00Z'), '2026-12-01', DAYS, 'UTC'))).toEqual(['d3', 'd4'])
  })
  it('reads dates in the place time zone', () => {
    // 23:30 UTC on Dec 1 is already Dec 2 in Lisbon summer-time-free zone +1 (Berlin).
    expect(ids(lodgingDays(b('2026-12-01T23:30:00Z', '2026-12-03T10:00:00Z'), '2026-12-01', DAYS, 'Europe/Berlin'))).toEqual(['d2'])
  })
})

describe('helpers', () => {
  it('lists only accommodation and campsite bookings as lodging bookings', () => {
    expect(['accommodation', 'campsite', 'train', 'other'].map((type) => isLodgingBooking({ type }))).toEqual([true, true, false, false])
  })
  it('reports days that sleep at another lodging', () => {
    const lodgings = [{ id: 'L1', place: { name: 'Old' } }, { id: 'L2', place: { name: 'Mine' } }] as never
    const out = takenBy([d('d1', 0, 'L1'), d('d2', 1, 'L2'), d('d3', 2)], lodgings, 'L2')
    expect(out.map((x) => [x.day.id, x.place])).toEqual([['d1', 'Old']])
    expect(linkedLodging([{ id: 'L2', booking_id: 'b1' }] as never, 'b1')?.id).toBe('L2')
  })
})

const trip = {
  id: T, title: 'Portugal', start_date: '2026-12-01', end_date: '2026-12-04', travel_style: 'city_trip', vehicle_profile: null,
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null, cover_image_url: null,
  version: 1, created_at: NOW, updated_at: NOW,
}
const booking = (over: Partial<Booking> = {}): Booking => ({
  id: 'b1', version: 1, trip_id: T, stop_id: null, type: 'accommodation', provider: 'Hotel Alfama', confirmation_code: null,
  starts_at: '2026-12-01T15:00:00Z', ends_at: '2026-12-03T10:00:00Z', start_place_id: 'p-h', end_place_id: null, price_minor: null,
  currency: null, details: {}, has_attachment: false, source: 'manual', traveller_ids: [], ...over,
})

describe('writeUseAsLodging (offline, local writes)', () => {
  beforeEach(async () => {
    await seedItinerary(trip, 'owner', [
      { id: 'd1', trip_id: T, position: 0, stops: [] }, { id: 'd2', trip_id: T, position: 1, stops: [] }, { id: 'd3', trip_id: T, position: 2, stops: [] },
    ] as never)
    await db.places.bulkPut([
      { id: 'p-h', version: 1, deleted_at: null, name: 'Hotel Alfama', longitude: -9.1, latitude: 38.7, address: 'Rua 1', country_code: 'PT', timezone: null, category: 'hotel' },
      { id: 'p-h2', version: 1, deleted_at: null, name: 'Other', longitude: -9.1, latitude: 38.7, address: null, country_code: 'PT', timezone: null, category: 'hotel' },
    ] as never[])
  })

  it('creates a lodging linked to the booking for the given days', async () => {
    const r = await writeUseAsLodging(db, booking(), ['d1', 'd2'], undefined)
    expect(r.ok).toBe(true)
    const [l] = await readLodgings(db, T)
    expect([l.booking_id, l.place.name, l.days.map((x) => x.id)]).toEqual(['b1', 'Hotel Alfama', ['d1', 'd2']])
    expect(await db.outbox.count()).toBeGreaterThan(0)
  })

  it('updates the linked lodging instead of creating a duplicate', async () => {
    await writeUseAsLodging(db, booking(), ['d1', 'd2'], undefined)
    const [first] = await readLodgings(db, T)
    const r = await writeUseAsLodging(db, booking({ start_place_id: 'p-h2' }), ['d2', 'd3'], first)
    expect(r).toEqual({ ok: true, lodgingId: first.id })
    const all = await readLodgings(db, T)
    expect(all).toHaveLength(1)
    expect([all[0].place.name, all[0].days.map((x) => x.id)]).toEqual(['Other', ['d2', 'd3']])
    expect((await readDays(db, T)).map((x) => x.lodging_id ?? null)).toEqual([null, first.id, first.id])
  })

  it('does nothing without a start place or days', async () => {
    expect(await writeUseAsLodging(db, booking({ start_place_id: null }), ['d1'], undefined)).toEqual({ ok: false, reason: 'no_place' })
    expect(await writeUseAsLodging(db, booking(), [], undefined)).toEqual({ ok: false, reason: 'no_days' })
    expect(await readLodgings(db, T)).toEqual([])
  })
})

describe('lodgingDays zone fallback (pins the current behaviour)', () => {
  it('reads the device zone for an unknown zone, like no zone', () => {
    const booking = { starts_at: '2027-03-10T23:30:00Z', ends_at: '2027-03-12T10:00:00Z' }
    const days = [0, 1, 2].map((position) => ({ id: `d${position}`, position }) as Day)
    expect(lodgingDays(booking, '2027-03-10', days, 'Not/AZone')).toEqual(lodgingDays(booking, '2027-03-10', days, null))
  })
})
