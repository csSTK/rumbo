import { beforeEach, describe, expect, it } from 'vitest'
import { RumboDb } from '../../shared/offline/db'
import {
  ForbiddenError,
  readDays,
  readLegs,
  readTrip,
  readTrips,
  writeAddStop,
  writeCreateDay,
  writeCreateTrip,
  writeCreateTripWithStop,
  writeDeleteDay,
  writeDeleteStop,
  writeDeleteTrip,
  writeMoveDay,
  writePatchStop,
  writePatchTrip,
} from './local'

const T = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
let db: RumboDb

const trip = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  version: 1,
  title: id,
  start_date: null,
  end_date: null,
  travel_style: 'road_trip',
  vehicle_profile: 'car',
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
  created_at: NOW,
  updated_at: NOW,
  deleted_at: null,
  ...extra,
})
const day = (id: string, position: number, extra: Record<string, unknown> = {}) => ({
  id,
  version: 1,
  trip_id: T,
  position,
  title: null,
  notes: null,
  overnight_stop_id: null,
  deleted_at: null,
  ...extra,
})
const stop = (id: string, day_id: string, position: number, extra: Record<string, unknown> = {}) => ({
  id,
  version: 1,
  day_id,
  position,
  place_id: `p-${id}`,
  kind: 'sight',
  planned_arrival: null,
  planned_departure: null,
  duration_minutes: null,
  notes: null,
  source: 'manual',
  deleted_at: null,
  ...extra,
})
const place = (id: string, name: string) => ({
  id,
  version: 1,
  name,
  longitude: -9,
  latitude: 38,
  country_code: 'PT',
  deleted_at: null,
})

async function seed() {
  await db.setMeta('cursor', 'c')
  await db.trips.put(trip(T))
  await db.memberships.put({ trip_id: T, role: 'editor' })
  await db.days.bulkPut([day('d1', 0), day('d2', 1)])
  await db.places.bulkPut([place('p-s1', 'Lisbon'), place('p-s2', 'Sintra'), place('p-s3', 'Faro')])
  await db.stops.bulkPut([stop('s1', 'd1', 0), stop('s2', 'd1', 1), stop('s3', 'd2', 0)])
}

beforeEach(async () => {
  db = new RumboDb(`test-${Math.random()}`)
  await seed()
})

describe('reading', () => {
  it('lists trips with their role and hides tombstones', async () => {
    await db.trips.put(trip('gone', { deleted_at: NOW }))
    await db.memberships.put({ trip_id: 'gone', role: 'owner' })
    const { trips, synced } = await readTrips(db)
    expect(synced).toBe(true)
    expect(trips.map((t) => [t.id, t.role])).toEqual([[T, 'editor']])
  })

  it('returns the trip with its membership role, or null when deleted or unknown', async () => {
    expect((await readTrip(db, T)).trip).toMatchObject({ id: T, title: T, role: 'editor' })
    await db.trips.update(T, { deleted_at: NOW })
    expect((await readTrip(db, T)).trip).toBeNull()
    expect((await readTrip(db, 'nope')).trip).toBeNull()
  })

  it('is not synced before the first pull', async () => {
    await db.meta.clear()
    expect((await readTrips(db)).synced).toBe(false)
  })

  it('builds days with ordered stops and their places', async () => {
    const days = await readDays(db, T)
    expect(days.map((d) => d.id)).toEqual(['d1', 'd2'])
    expect(days[0].stops.map((s) => [s.id, s.place.name])).toEqual([
      ['s1', 'Lisbon'],
      ['s2', 'Sintra'],
    ])
  })

  it('carries each place time zone into the stop place (null when the place has none)', async () => {
    await db.places.update('p-s1', { timezone: 'Europe/Lisbon' })
    const stops = (await readDays(db, T))[0].stops
    expect(stops[0].place.timezone).toBe('Europe/Lisbon')
    expect(stops[1].place.timezone).toBeNull()
  })

  it('hides deleted stops, deleted days (with their stops) and the days of deleted trips', async () => {
    await db.stops.update('s1', { deleted_at: NOW })
    await db.days.update('d2', { deleted_at: NOW })
    const days = await readDays(db, T)
    expect(days.map((d) => d.id)).toEqual(['d1'])
    expect(days[0].stops.map((s) => s.id)).toEqual(['s2'])
    await db.trips.update(T, { deleted_at: NOW })
    expect(await readDays(db, T)).toEqual([])
  })

  it('reads legs between live stops only', async () => {
    await db.route_legs.bulkPut([
      { id: 'l1', version: 1, trip_id: T, from_stop_id: 's1', to_stop_id: 's2', mode: 'drive', distance_m: 5, duration_s: 6, geometry: [[0, 0], [1, 1]], toll_countries: ['PT'], deleted_at: null },
      { id: 'l2', version: 1, trip_id: T, from_stop_id: 's2', to_stop_id: 's3', mode: 'drive', distance_m: 5, duration_s: 6, geometry: null, toll_countries: [], deleted_at: NOW },
    ])
    expect(await readLegs(db, T)).toEqual([
      { id: 'l1', from_stop_id: 's1', to_stop_id: 's2', status: 'computed', mode: 'drive', distance_m: 5, duration_s: 6, geometry: [[0, 0], [1, 1]], toll_countries: ['PT'] },
    ])
  })
})

describe('writing', () => {
  it('creates a trip locally, queues it and makes the creator the owner', async () => {
    await writeCreateTrip(db, { id: 'new', title: 'Alps', travel_style: 'backpacking' })
    expect((await readTrip(db, 'new')).trip).toMatchObject({ title: 'Alps', role: 'owner', version: 0 })
    expect(await db.outbox.get('trips:new')).toMatchObject({ base_version: null, data: { title: 'Alps' } })
  })

  it('stamps a local created_at when a trip is created', async () => {
    await writeCreateTrip(db, { id: 'new2', title: 'Alps', travel_style: 'backpacking' })
    const { trip } = await readTrip(db, 'new2')
    expect(trip?.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('creates a trip with Day 1 and the picked place as first stop, all queued', async () => {
    const place = {
      id: 'p-lis', name: 'Lisbon', longitude: -9.1, latitude: 38.7, address: null,
      country_code: 'PT', timezone: 'Europe/Lisbon', category: 'city',
    }
    await writeCreateTripWithStop(db, { id: 'wp', title: 'Lisbon', travel_style: 'city_trip' }, place)
    const days = await readDays(db, 'wp')
    expect(days).toHaveLength(1)
    expect(days[0].stops.map((s) => s.place.name)).toEqual(['Lisbon'])
    const keys = (await db.outbox.toArray()).map((e) => e.table)
    expect(keys).toContain('trips')
    expect(keys).toContain('days')
    expect(keys).toContain('stops')
    const outbox = await db.outbox.toArray()
    const day = outbox.find((e) => e.table === 'days')!
    expect(day.data.trip_id).toBe('wp')
    expect(outbox.find((e) => e.table === 'stops')!.data.day_id).toBe(day.id)
  })

  it('creates a trip with Day 1 and no stop when no place is given', async () => {
    await writeCreateTripWithStop(db, { id: 'np', title: 'New trip', travel_style: 'road_trip' }, null)
    const days = await readDays(db, 'np')
    expect(days).toHaveLength(1)
    expect(days[0].stops).toHaveLength(0)
    expect((await db.outbox.toArray()).some((e) => e.table === 'stops' && e.data.day_id === days[0].id)).toBe(false)
  })

  it('creates a day at the end', async () => {
    const id = await writeCreateDay(db, T)
    expect((await readDays(db, T)).map((d) => d.id)).toEqual(['d1', 'd2', id])
    expect(await db.outbox.get(`days:${id}`)).toMatchObject({
      base_version: null,
      data: { trip_id: T, position: 2 },
    })
  })

  it('adds a stop at the end of the day and caches its place without queueing it', async () => {
    const id = await writeAddStop(db, 'd1', {
      id: 'p-porto', name: 'Porto', longitude: -8.6, latitude: 41.1, address: null,
      country_code: 'PT', timezone: 'Europe/Lisbon', category: null,
    })
    const d1 = (await readDays(db, T))[0]
    expect(d1.stops.map((s) => s.place.name)).toEqual(['Lisbon', 'Sintra', 'Porto'])
    expect(await db.outbox.get(`stops:${id}`)).toMatchObject({
      data: { day_id: 'd1', place_id: 'p-porto', position: 2 },
    })
    expect(await db.outbox.get('places:p-porto')).toBeUndefined()
  })

  it('adds a stop with the given kind', async () => {
    const id = await writeAddStop(db, 'd1', {
      id: 'p-camp', name: 'Camping Sintra', longitude: -9.3, latitude: 38.8, address: null,
      country_code: 'PT', timezone: 'Europe/Lisbon', category: 'campsite',
    }, 'sleep')
    expect(await db.outbox.get(`stops:${id}`)).toMatchObject({ data: { kind: 'sleep' } })
  })

  it('reorders with contiguous local positions but queues only the moved stop', async () => {
    await writePatchStop(db, 's2', { position: 0 })
    const stops = (await readDays(db, T))[0].stops
    expect(stops.map((s) => [s.id, s.position])).toEqual([['s2', 0], ['s1', 1]])
    expect(await db.outbox.get('stops:s2')).toMatchObject({ base_version: 1, data: { position: 0 } })
    expect(await db.outbox.get('stops:s1')).toBeUndefined()
  })

  it('patches fields of a stop', async () => {
    await writePatchStop(db, 's1', { notes: 'hi', kind: 'food' })
    expect((await readDays(db, T))[0].stops[0]).toMatchObject({ notes: 'hi', kind: 'food' })
    expect((await db.outbox.get('stops:s1'))?.data).toEqual({ notes: 'hi', kind: 'food' })
  })

  it('deletes a stop as a tombstone, closes the gap and clears the overnight stop', async () => {
    await db.days.update('d1', { overnight_stop_id: 's1' })
    await writeDeleteStop(db, 's1')
    const d1 = (await readDays(db, T))[0]
    expect(d1.stops.map((s) => [s.id, s.position])).toEqual([['s2', 0]])
    expect(d1.overnight_stop_id).toBeNull()
    expect(await db.stops.get('s1')).toMatchObject({ deleted_at: expect.any(String) })
    expect(await db.outbox.get('stops:s1')).toMatchObject({ deleted: true })
  })
})

describe('trip and day edits', () => {
  it('queues a trip patch with only the changed fields and updates the local row', async () => {
    await writePatchTrip(db, T, { title: 'Algarve', daily_budget_minor: 5000, daily_budget_currency: 'EUR' })
    expect((await readTrip(db, T)).trip).toMatchObject({ title: 'Algarve', daily_budget_minor: 5000 })
    expect(await db.outbox.get(`trips:${T}`)).toMatchObject({
      base_version: 1,
      data: { title: 'Algarve', daily_budget_minor: 5000, daily_budget_currency: 'EUR' },
    })
  })

  it('deletes a trip as a tombstone that hides it and queues the delete', async () => {
    await db.memberships.put({ trip_id: T, role: 'owner' })
    await writeDeleteTrip(db, T)
    expect((await readTrip(db, T)).trip).toBeNull()
    expect((await readTrips(db)).trips).toEqual([])
    expect(await db.outbox.get(`trips:${T}`)).toMatchObject({ deleted: true })
  })

  it('moves a day, keeping positions contiguous and queueing only the moved day', async () => {
    await writeMoveDay(db, 'd2', 0)
    expect((await readDays(db, T)).map((d) => d.id)).toEqual(['d2', 'd1'])
    expect((await db.days.get('d1'))?.position).toBe(1)
    expect(await db.outbox.get('days:d2')).toMatchObject({ data: { position: 0 } })
    expect(await db.outbox.get('days:d1')).toBeUndefined()
  })

  it('deletes a day as a tombstone, hides its stops and closes the position gap', async () => {
    await writeDeleteDay(db, 'd1')
    const days = await readDays(db, T)
    expect(days.map((d) => [d.id, d.position])).toEqual([['d2', 0]])
    expect(await db.outbox.get('days:d1')).toMatchObject({ deleted: true })
    expect((await db.days.get('d1'))?.deleted_at).toBeTruthy()
  })

  it('drops the queued create of a stop in a deleted day that the server never saw', async () => {
    const id = await writeAddStop(db, 'd1', { id: 'p-s1', name: 'Lisbon', longitude: -9, latitude: 38, address: null, country_code: 'PT', timezone: null, category: null } as never)
    await writeDeleteDay(db, 'd1')
    expect(await db.outbox.get(`stops:${id}`)).toBeUndefined()
  })
})

describe('role guard', () => {
  async function asViewer() {
    await db.memberships.put({ trip_id: T, role: 'viewer' })
  }

  it('refuses every write for a viewer and queues nothing', async () => {
    await asViewer()
    const place = { id: 'p-s1', name: 'Lisbon', longitude: -9, latitude: 38, address: null, country_code: 'PT', timezone: null, category: null }
    const writes = [
      () => writeCreateDay(db, T),
      () => writeAddStop(db, 'd1', place as never),
      () => writePatchStop(db, 's1', { notes: 'x' }),
      () => writeDeleteStop(db, 's1'),
      () => writeMoveDay(db, 'd1', 1),
      () => writeDeleteDay(db, 'd1'),
      () => writePatchTrip(db, T, { title: 'x' }),
    ]
    for (const write of writes) await expect(write()).rejects.toBeInstanceOf(ForbiddenError)
    expect(await db.outbox.count()).toBe(0)
  })

  it('refuses writes without a stored membership (treated as viewer)', async () => {
    await db.memberships.delete(T)
    await expect(writeCreateDay(db, T)).rejects.toBeInstanceOf(ForbiddenError)
  })

  it('lets only an owner delete the trip', async () => {
    await expect(writeDeleteTrip(db, T)).rejects.toBeInstanceOf(ForbiddenError)
    expect(await db.outbox.count()).toBe(0)
    await db.memberships.put({ trip_id: T, role: 'owner' })
    await writeDeleteTrip(db, T)
    expect(await db.outbox.count()).toBe(1)
  })

  it('allows editors to write', async () => {
    await writePatchStop(db, 's1', { notes: 'x' })
    expect(await db.outbox.count()).toBe(1)
  })
})
