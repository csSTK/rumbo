import Dexie from 'dexie'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { writeCreateEntry } from '../journal/local'
import { enqueueChange, onOutboxWrite } from '../../shared/offline/outbox'
import { readNote } from '../notes/local'
import { RumboDb, SYNC_TABLES } from '../../shared/offline/db'
import {
  ForbiddenError,
  guardedTransaction,
  MAX_GENERATED_DAYS,
  MAX_STAY_NIGHTS,
  readDays,
  readLegs,
  readOriginLegs,
  readTrip,
  readTrips,
  writeAddStop,
  writeCreateDay,
  writeCreateTrip,
  writeCreateTripWithDestination,
  writeCreateTripWithStays,
  writeDeleteDay,
  writeDeleteStop,
  writeDeleteTrip,
  writeMoveDay,
  writePatchStop,
  writePatchTrip,
  writePatchTripWithDestination,
  exceedsDayCap,
  readStays,
  writeCreateStay,
  writeDeleteStay,
  writeMoveStay,
  writeSetStayNights,
  writeStepStayNights,
  readAbsences,
  writeSetAbsent,
  readLodgings,
  writeAddLodging,
  writeDeleteLodging,
  writeUpdateLodging,
  reconcileStayAfterTheirs,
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

  it('carries each place opening hours into the stop place (null when the place has none)', async () => {
    await db.places.update('p-s1', { opening_hours: 'Mo-Fr 10:00-18:00' })
    const stops = (await readDays(db, T))[0].stops
    expect(stops[0].place.opening_hours).toBe('Mo-Fr 10:00-18:00')
    expect(stops[1].place.opening_hours).toBeNull()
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
      { id: 'l1', version: 1, trip_id: T, from_stop_id: 's1', to_stop_id: 's2', mode: 'drive', distance_m: 5, duration_s: 6, geometry: [[0, 0], [1, 1]], toll_countries: ['PT'], unpaved_m: 2400, has_ferry: true, deleted_at: null },
      { id: 'l2', version: 1, trip_id: T, from_stop_id: 's2', to_stop_id: 's3', mode: 'drive', distance_m: 5, duration_s: 6, geometry: null, toll_countries: [], deleted_at: NOW },
    ])
    expect(await readLegs(db, T)).toEqual([
      { id: 'l1', from_stop_id: 's1', to_stop_id: 's2', status: 'computed', mode: 'drive', distance_m: 5, duration_s: 6, geometry: [[0, 0], [1, 1]], toll_countries: ['PT'], unpaved_m: 2400, has_ferry: true, low_emission_zones: null },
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

  const lisbon = {
    id: 'p-lis', name: 'Lisbon', longitude: -9.1, latitude: 38.7, address: null,
    country_code: 'PT', timezone: 'Europe/Lisbon', category: 'city',
  }
  const dates = { start_date: '2026-12-01', end_date: '2026-12-04' }

  it('city trip with 4 dates: 4 days, destination set, no stop, place not queued', async () => {
    await writeCreateTripWithDestination(db, { id: 'ct', title: 'Lisbon', travel_style: 'city_trip', ...dates }, lisbon)
    const days = await readDays(db, 'ct')
    expect(days).toHaveLength(4)
    expect(days.every((d) => d.stops.length === 0)).toBe(true)
    const { trip } = await readTrip(db, 'ct')
    expect(trip).toMatchObject({ destination_place_id: 'p-lis', destination: { id: 'p-lis', name: 'Lisbon' } })
    expect((await readTrips(db)).trips.find((t) => t.id === 'ct')?.destination?.name).toBe('Lisbon')
    const outbox = await db.outbox.toArray()
    expect(outbox.some((e) => e.table === 'places')).toBe(false)
    expect(outbox.some((e) => e.table === 'stops')).toBe(false)
    expect(outbox.find((e) => e.table === 'trips')!.data.destination_place_id).toBe('p-lis')
  })

  const porto = { ...lisbon, id: 'p-por', name: 'Porto' }
  const faro = { ...lisbon, id: 'p-far', name: 'Faro' }

  const lisbonBox: [number, number, number, number] = [-9.3, 38.6, -9.0, 38.8]

  it('stores the search result bbox so the destination and every stay place carry it', async () => {
    await writeCreateTripWithStays(
      db,
      { id: 'bb', title: 'x', travel_style: 'city_trip' },
      [
        { place: { ...lisbon, bbox: lisbonBox }, nights: 1 },
        { place: { ...porto, bbox: [-8.7, 41.1, -8.5, 41.2] }, nights: 1 },
        { place: { ...faro, bbox: [-8.0, 37.0, -7.9, 37.1] }, nights: 1 },
      ],
    )
    expect((await readTrip(db, 'bb')).trip!.destination!.bbox).toEqual(lisbonBox)
    const stays = await readStays(db, 'bb')
    expect(stays.map((s) => s.place.bbox)).toEqual([lisbonBox, [-8.7, 41.1, -8.5, 41.2], [-8.0, 37.0, -7.9, 37.1]])
  })

  it('drops a bbox crossing the antimeridian so the map and search use the point', async () => {
    await writeCreateTripWithDestination(
      db,
      { id: 'fj', title: 'x', travel_style: 'city_trip' },
      { ...lisbon, bbox: [177.2, -17, -179.8, -16] },
    )
    expect((await readTrip(db, 'fj')).trip!.destination!.bbox).toBeUndefined()
  })

  it('ignores an invalid bbox on a search result', async () => {
    await writeCreateTripWithDestination(
      db,
      { id: 'bad', title: 'x', travel_style: 'city_trip' },
      { ...lisbon, bbox: [1, 2, 0, 3] },
    )
    expect((await readTrip(db, 'bad')).trip!.destination!.bbox).toBeUndefined()
  })

  it('fills in the bbox of a cached place that has none without touching its other fields or version', async () => {
    await db.places.put({ ...place('p-lis', 'Lisbon cached'), version: 1 })
    await writeCreateTripWithDestination(
      db,
      { id: 'fill', title: 'x', travel_style: 'city_trip' },
      { ...lisbon, bbox: lisbonBox },
    )
    const row = await db.places.get('p-lis')
    expect(row).toMatchObject({ name: 'Lisbon cached', version: 1, bbox: lisbonBox })
  })

  it('multi-city trip: one stay per city in order with its nights and one day per night, destination = first city', async () => {
    await writeCreateTripWithStays(
      db,
      { id: 'mc', title: 'Lisbon, Porto & Faro', travel_style: 'city_trip', start_date: '2026-12-01' },
      [
        { place: lisbon, nights: 2 },
        { place: porto, nights: 3 },
        { place: faro, nights: 1 },
      ],
    )
    const stays = await readStays(db, 'mc')
    expect(stays.map((s) => [s.place.name, s.nights, s.position, s.days.length])).toEqual([
      ['Lisbon', 2, 0, 2],
      ['Porto', 3, 1, 3],
      ['Faro', 1, 2, 1],
    ])
    const days = await readDays(db, 'mc')
    expect(days.map((d) => d.position)).toEqual([0, 1, 2, 3, 4, 5])
    expect(days.map((d) => d.stay_id)).toEqual([
      stays[0].id, stays[0].id, stays[1].id, stays[1].id, stays[1].id, stays[2].id,
    ])
    const { trip } = await readTrip(db, 'mc')
    expect(trip).toMatchObject({ destination_place_id: 'p-lis', end_date: '2026-12-06' })
    const outbox = await db.outbox.toArray()
    expect(outbox.some((e) => e.table === 'stops')).toBe(false)
    expect(outbox.some((e) => e.table === 'places')).toBe(false)
    expect(outbox.filter((e) => e.table === 'stays').map((e) => e.data.position).sort()).toEqual([0, 1, 2])
    expect(outbox.filter((e) => e.table === 'days').map((e) => e.data.position).sort((a, b) => Number(a) - Number(b))).toEqual([0, 1, 2, 3, 4, 5])
  })

  it('multi-place backpacking trip: stays and days like a city trip, plus the first place as Day 1 first stop', async () => {
    await writeCreateTripWithStays(db, { id: 'bp', title: 'Lisbon & Porto', travel_style: 'backpacking', start_date: '2026-12-01' }, [
      { place: lisbon, nights: 3 },
      { place: porto, nights: 2 },
    ])
    expect((await readStays(db, 'bp')).map((s) => [s.place.name, s.nights])).toEqual([['Lisbon', 3], ['Porto', 2]])
    const days = await readDays(db, 'bp')
    expect(days).toHaveLength(5)
    expect(days.map((d) => d.stops.length)).toEqual([1, 0, 0, 0, 0])
    expect(days[0].stops[0].place.name).toBe('Lisbon')
    const { trip } = await readTrip(db, 'bp')
    expect(trip).toMatchObject({ travel_style: 'backpacking', end_date: '2026-12-05' })
  })

  it('multi-city trip without a start date keeps days undated and the cap of 60 days, later cities give way', async () => {
    await writeCreateTripWithStays(db, { id: 'cap', title: 'x', travel_style: 'city_trip' }, [
      { place: lisbon, nights: 50 },
      { place: porto, nights: 30 },
      { place: faro, nights: 5 },
    ])
    const stays = await readStays(db, 'cap')
    expect(stays.map((s) => s.nights)).toEqual([50, 9, 1])
    expect(await readDays(db, 'cap')).toHaveLength(MAX_GENERATED_DAYS)
    expect((await readTrip(db, 'cap')).trip?.end_date).toBeNull()
  })

  it('road trip with 4 dates: 4 days and the place as Day 1 first stop, queued trip -> days -> stop', async () => {
    await writeCreateTripWithDestination(db, { id: 'rt', title: 'Lisbon', travel_style: 'road_trip', ...dates }, lisbon)
    const days = await readDays(db, 'rt')
    expect(days).toHaveLength(4)
    expect(days[0].stops.map((s) => s.place.name)).toEqual(['Lisbon'])
    expect(days.slice(1).every((d) => d.stops.length === 0)).toBe(true)
    const outbox = await db.outbox.toArray()
    // The engine pushes in SYNC_TABLES order (trips, places, days, stops), so parents precede children.
    const order = outbox.map((e) => e.table).sort((a, b) => SYNC_TABLES.indexOf(a) - SYNC_TABLES.indexOf(b))
    expect(order[0]).toBe('trips')
    expect(order.lastIndexOf('days')).toBeLessThan(order.indexOf('stops'))
    expect(order.filter((t) => t === 'days')).toHaveLength(4)
    expect(outbox.find((e) => e.table === 'stops')!.data.day_id).toBe(days[0].id)
  })

  it('creates one day without dates and no stop without a place', async () => {
    await writeCreateTripWithDestination(db, { id: 'np', title: 'New trip', travel_style: 'road_trip' }, null)
    const days = await readDays(db, 'np')
    expect(days).toHaveLength(1)
    expect(days[0].stops).toHaveLength(0)
    expect((await readTrip(db, 'np')).trip?.destination).toBeNull()
    expect((await db.outbox.toArray()).some((e) => e.table === 'stops')).toBe(false)
  })

  it('caps generated days at MAX_GENERATED_DAYS', async () => {
    await writeCreateTripWithDestination(
      db,
      { id: 'long', title: 'Long', travel_style: 'city_trip', start_date: '2026-01-01', end_date: '2026-12-31' },
      lisbon,
    )
    expect(await readDays(db, 'long')).toHaveLength(MAX_GENERATED_DAYS)
    expect(MAX_GENERATED_DAYS).toBe(60)
  })

  it('rejects a date extension that would push the last stay above MAX_STAY_NIGHTS, writing nothing', async () => {
    await writeCreateTripWithDestination(db, { id: 'cap', title: 'X', travel_style: 'city_trip', ...dates }, lisbon)
    const stay = (await db.stays.toArray()).find((s) => s.trip_id === 'cap')!
    await db.stays.update(stay.id, { nights: MAX_STAY_NIGHTS })
    const outbox = (await db.outbox.toArray()).length
    const days = (await readDays(db, 'cap')).length
    await expect(writePatchTrip(db, 'cap', { end_date: '2026-12-06' })).rejects.toThrow(RangeError)
    expect((await db.outbox.toArray()).length).toBe(outbox)
    expect(await readDays(db, 'cap')).toHaveLength(days)
    expect((await readTrip(db, 'cap')).trip?.end_date).toBe(dates.end_date)
  })

  it('caps appended days at MAX_GENERATED_DAYS in total for a far-future end date, with a stay', async () => {
    await writeCreateTripWithDestination(db, { id: 'far', title: 'X', travel_style: 'city_trip', ...dates }, lisbon)
    await writePatchTrip(db, 'far', { end_date: '2062-12-01' })
    expect(await readDays(db, 'far')).toHaveLength(MAX_GENERATED_DAYS)
    const stay = (await db.stays.toArray()).find((s) => s.trip_id === 'far')!
    expect(stay.nights).toBe(MAX_GENERATED_DAYS)
    expect((await db.outbox.toArray()).filter((e) => e.table === 'days')).toHaveLength(MAX_GENERATED_DAYS)
    expect((await readTrip(db, 'far')).trip?.end_date).toBe('2062-12-01')
  })

  it('caps appended days at MAX_GENERATED_DAYS in total for a far-future end date, without stays', async () => {
    await writeCreateTripWithDestination(db, { id: 'far2', title: 'X', travel_style: 'road_trip', ...dates }, lisbon)
    await db.stays.clear()
    await writePatchTrip(db, 'far2', { end_date: '2062-12-01' })
    expect(await readDays(db, 'far2')).toHaveLength(MAX_GENERATED_DAYS)
    expect((await db.outbox.toArray()).filter((e) => e.table === 'days')).toHaveLength(MAX_GENERATED_DAYS)
  })

  it('appends missing days when the end date is extended, and never deletes when shortened', async () => {
    await writeCreateTripWithDestination(db, { id: 'ext', title: 'X', travel_style: 'city_trip', ...dates }, lisbon)
    await writePatchTrip(db, 'ext', { end_date: '2026-12-06' })
    let days = await readDays(db, 'ext')
    expect(days).toHaveLength(6)
    expect(days.map((d) => d.position)).toEqual([0, 1, 2, 3, 4, 5])
    await writePatchTrip(db, 'ext', { end_date: '2026-12-02' })
    days = await readDays(db, 'ext')
    expect(days).toHaveLength(6)
  })

  it('moving the start earlier without an end shifts the end like the server: no extra days', async () => {
    await writeCreateTripWithDestination(db, { id: 'sh', title: 'X', travel_style: 'city_trip', ...dates }, lisbon)
    await writePatchTrip(db, 'sh', { start_date: '2026-11-29' })
    expect(await readDays(db, 'sh')).toHaveLength(4)
    expect((await readTrip(db, 'sh')).trip).toMatchObject({ start_date: '2026-11-29', end_date: '2026-12-02' })
    expect((await db.outbox.get('trips:sh'))?.data).toMatchObject({ start_date: '2026-11-29', end_date: '2026-12-02' })
  })

  it('moving the start later without an end keeps the day count', async () => {
    await writeCreateTripWithDestination(db, { id: 'sl', title: 'X', travel_style: 'city_trip', ...dates }, lisbon)
    await writePatchTrip(db, 'sl', { start_date: '2026-12-10' })
    expect(await readDays(db, 'sl')).toHaveLength(4)
    expect((await readTrip(db, 'sl')).trip?.end_date).toBe('2026-12-13')
  })

  it('refuses a viewer extending dates', async () => {
    await db.trips.put(trip('v', { start_date: '2026-12-01', end_date: '2026-12-02' }))
    await db.memberships.put({ trip_id: 'v', role: 'viewer' })
    await expect(writePatchTrip(db, 'v', { end_date: '2026-12-09' })).rejects.toBeInstanceOf(ForbiddenError)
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

  it('reorders with contiguous local positions and queues the final position of every stop that moved', async () => {
    await writePatchStop(db, 's2', { position: 0 })
    const stops = (await readDays(db, T))[0].stops
    expect(stops.map((s) => [s.id, s.position])).toEqual([['s2', 0], ['s1', 1]])
    expect(await db.outbox.get('stops:s2')).toMatchObject({ base_version: 1, data: { position: 0 } })
    expect(await db.outbox.get('stops:s1')).toMatchObject({ base_version: 1, data: { position: 1 } })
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

describe('private notes of deleted targets', () => {
  const note = (id: string, extra: Record<string, unknown>) =>
    db.private_notes.put({ id, version: 1, deleted_at: null, trip_id: T, day_id: null, stop_id: null, text: 'x', ...extra })

  it('hides the note of a stop deleted offline and drops its queued edit', async () => {
    await note('n1', { stop_id: 's1' })
    await db.outbox.put({ key: 'private_notes:n1', table: 'private_notes', id: 'n1', base_version: 1, deleted: false, data: { text: 'y' }, rev: 1, before: null })
    await writeDeleteStop(db, 's1')
    expect(await readNote(db, T, { kind: 'stop', id: 's1' })).toBeNull()
    expect(await db.private_notes.get('n1')).toMatchObject({ deleted_at: expect.any(String) })
    expect(await db.outbox.get('private_notes:n1')).toBeUndefined()
  })

  it('hides the notes of a day and its stops deleted offline, keeping other notes', async () => {
    await note('n1', { day_id: 'd1' })
    await note('n2', { stop_id: 's2' })
    await note('n3', { stop_id: null })
    await writeDeleteDay(db, 'd1')
    expect(await readNote(db, T, { kind: 'day', id: 'd1' })).toBeNull()
    expect(await readNote(db, T, { kind: 'stop', id: 's2' })).toBeNull()
    expect(await readNote(db, T, { kind: 'trip' })).not.toBeNull()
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

  it('moves a day, keeping positions contiguous and queueing every day that changed place', async () => {
    await writeMoveDay(db, 'd2', 0)
    expect((await readDays(db, T)).map((d) => d.id)).toEqual(['d2', 'd1'])
    expect((await db.days.get('d1'))?.position).toBe(1)
    expect(await db.outbox.get('days:d2')).toMatchObject({ data: { position: 0 } })
    expect(await db.outbox.get('days:d1')).toMatchObject({ data: { position: 1 } })
  })

  it('deleting a stop refreshes the queued position of a stop that moves up, and queues nothing else', async () => {
    await db.stops.put({ ...(await db.stops.get('s2'))!, position: 1 })
    await db.stops.put({ id: 's9', version: 1, day_id: 'd1', position: 2, place_id: 'p-s1', kind: 'sight', planned_arrival: null, planned_departure: null, duration_minutes: null, notes: null, source: 'manual', deleted_at: null })
    await writePatchStop(db, 's9', { position: 2, notes: 'x' })
    await writeDeleteStop(db, 's1')
    expect((await db.outbox.get('stops:s9'))?.data).toMatchObject({ position: 1 })
    expect(await db.outbox.get('stops:s2')).toBeUndefined()
  })

  it('deletes a day as a tombstone, hides its stops and closes the position gap', async () => {
    await writeDeleteDay(db, 'd1')
    const days = await readDays(db, T)
    expect(days.map((d) => [d.id, d.position])).toEqual([['d2', 0]])
    expect(await db.outbox.get('days:d1')).toMatchObject({ deleted: true })
    expect((await db.days.get('d1'))?.deleted_at).toBeTruthy()
  })

  it('moves the end date back when the last day of a dated trip is deleted', async () => {
    await db.trips.update(T, { start_date: '2027-05-01', end_date: '2027-05-02' })
    await writeDeleteDay(db, 'd2')
    expect(await db.outbox.get(`trips:${T}`)).toMatchObject({ data: { end_date: '2027-05-01' } })
  })

  it('keeps the end date when a middle day of a dated trip is deleted', async () => {
    await db.trips.update(T, { start_date: '2027-05-01', end_date: '2027-05-02' })
    await writeDeleteDay(db, 'd1')
    expect(await db.outbox.get(`trips:${T}`)).toBeUndefined()
  })

  it('leaves an undated trip untouched when its last day is deleted', async () => {
    await writeDeleteDay(db, 'd2')
    expect(await db.outbox.get(`trips:${T}`)).toBeUndefined()
  })

  it('drops the queued create of a stop in a deleted day that the server never saw', async () => {
    const id = await writeAddStop(db, 'd1', { id: 'p-s1', name: 'Lisbon', longitude: -9, latitude: 38, address: null, country_code: 'PT', timezone: null, category: null } as never)
    await writeDeleteDay(db, 'd1')
    expect(await db.outbox.get(`stops:${id}`)).toBeUndefined()
  })
})

describe('deleting a day with queued stop edits', () => {
  it('drops queued updates of synced stops in the day and keeps unrelated outbox entries', async () => {
    await writePatchStop(db, 's1', { notes: 'edit' })
    await writePatchStop(db, 's3', { notes: 'other day' })
    expect(await db.outbox.get('stops:s1')).toBeDefined()
    await writeDeleteDay(db, 'd1')
    expect(await db.outbox.get('stops:s1')).toBeUndefined()
    expect(await db.outbox.get('stops:s2')).toBeUndefined()
    expect(await db.outbox.get('stops:s3')).toMatchObject({ data: { notes: 'other day' } })
    expect(await db.outbox.get('days:d1')).toMatchObject({ deleted: true })
  })

  it('drops a queued delete of a synced stop in the day', async () => {
    await writeDeleteStop(db, 's2')
    await writeDeleteDay(db, 'd1')
    expect(await db.outbox.get('stops:s2')).toBeUndefined()
  })
})

describe('deleting a day with queued journal and absence changes', () => {
  const entry = (id: string, dayId: string) => ({ id, version: 1, day_id: dayId, text: 'x', deleted_at: null })

  it('drops queued journal edits and absence tombstones of the day, keeps other days', async () => {
    await db.journal_entries.bulkPut([entry('j1', 'd1'), entry('j2', 'd2')] as never)
    await db.day_absences.put({ id: 'a1', version: 1, trip_id: T, day_id: 'd1', user_id: 'u1', deleted_at: null } as never)
    await enqueueChange(db, 'journal_entries', 'j1', { text: 'edit' })
    await enqueueChange(db, 'journal_entries', 'j2', { text: 'other' })
    await enqueueChange(db, 'day_absences', 'a1', {}, { deleted: true })
    await writeDeleteDay(db, 'd1')
    expect(await db.outbox.get('journal_entries:j1')).toBeUndefined()
    expect(await db.outbox.get('day_absences:a1')).toBeUndefined()
    expect(await db.outbox.get('journal_entries:j2')).toMatchObject({ data: { text: 'other' } })
    expect(await db.outbox.get('days:d1')).toMatchObject({ deleted: true })
  })

  it('forgets a never-synced journal entry created on the day', async () => {
    const id = await writeCreateEntry(db, 'd1', 'hello', 'u1')
    await writeDeleteDay(db, 'd1')
    expect(await db.outbox.get(`journal_entries:${id}`)).toBeUndefined()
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

describe('writePatchTripWithDestination', () => {
  const lisbon = {
    id: 'p-lis', name: 'Lisbon', longitude: -9.1, latitude: 38.7, address: null,
    country_code: 'PT', timezone: 'Europe/Lisbon', category: 'city',
  }
  it('caches the picked place, queues only the id, and readTrip joins it', async () => {
    await db.trips.put(trip('d1'))
    await db.memberships.put({ trip_id: 'd1', role: 'owner' })
    await writePatchTripWithDestination(db, 'd1', { destination_place_id: lisbon.id }, lisbon)
    expect((await readTrip(db, 'd1')).trip?.destination).toMatchObject({ id: lisbon.id, name: lisbon.name })
    expect((await db.outbox.get('trips:d1'))?.data).toMatchObject({ destination_place_id: lisbon.id })
    expect((await db.outbox.toArray()).filter((e) => e.table === 'places')).toHaveLength(0)
  })

  it('clears the destination without a place', async () => {
    await writeCreateTripWithDestination(db, { id: 'd2', title: 'X', travel_style: 'city_trip' }, lisbon)
    await writePatchTripWithDestination(db, 'd2', { destination_place_id: null }, null)
    expect((await readTrip(db, 'd2')).trip?.destination).toBeNull()
  })
})

describe('exceedsDayCap', () => {
  it('is true only for ranges longer than MAX_GENERATED_DAYS', () => {
    expect(exceedsDayCap('2026-01-01', '2026-03-01')).toBe(false)
    expect(exceedsDayCap('2026-01-01', '2026-03-02')).toBe(true)
    expect(exceedsDayCap('2026-01-01', null)).toBe(false)
  })
})

describe('stays', () => {
  const sPlace = (id: string, name: string) => ({
    id, name, longitude: -9, latitude: 38, address: null, country_code: 'PT', timezone: 'Europe/Lisbon', category: 'city',
  })
  const stay = (id: string, place_id: string, position: number, nights: number) => ({
    id, version: 1, trip_id: T, place_id, position, nights, notes: null, deleted_at: null,
  })

  /** Stays A (d1, d2) and B (d3), then a detached day d4. Trip has dates 4 days. */
  async function seedStays() {
    await db.trips.update(T, { start_date: '2026-12-01', end_date: '2026-12-04' })
    await db.days.clear()
    await db.stops.clear()
    await db.days.bulkPut([
      day('d1', 0, { stay_id: 'A' }), day('d2', 1, { stay_id: 'A' }),
      day('d3', 2, { stay_id: 'B' }), day('d4', 3, { stay_id: null }),
    ])
    await db.stays.bulkPut([stay('A', 'p-s1', 0, 2), stay('B', 'p-s2', 1, 1)])
    await db.stops.bulkPut([stop('s1', 'd1', 0), stop('s2', 'd2', 0), stop('s3', 'd3', 0)])
  }
  const order = async () => (await readDays(db, T)).map((d) => [d.id, d.position, d.stay_id])
  const tableOrder = async () =>
    (await db.outbox.toArray()).map((e) => e.table).sort((a, b) => SYNC_TABLES.indexOf(a) - SYNC_TABLES.indexOf(b))

  it('reads stays with place and their days, in position order, hiding tombstones', async () => {
    await seedStays()
    await db.stays.put({ ...stay('C', 'p-s3', 2, 1), deleted_at: NOW })
    const stays = await readStays(db, T)
    expect(stays.map((s) => [s.id, s.place.name, s.nights, s.days.map((d) => d.id)])).toEqual([
      ['A', 'Lisbon', 2, ['d1', 'd2']],
      ['B', 'Sintra', 1, ['d3']],
    ])
    expect((await readDays(db, T)).map((d) => d.stay_id)).toEqual(['A', 'A', 'B', null])
  })

  it('creates a stay in the middle: new days sit before the next stay, positions stay contiguous, end date follows', async () => {
    await seedStays()
    const id = await writeCreateStay(db, T, sPlace('p-faro', 'Faro'), 2, 1, false)
    const stays = await readStays(db, T)
    expect(stays.map((s) => [s.id === id ? 'new' : s.id, s.position])).toEqual([['A', 0], ['new', 1], ['B', 2]])
    const days = await readDays(db, T)
    expect(days.map((d) => d.position)).toEqual([0, 1, 2, 3, 4, 5])
    expect(days.map((d) => d.stay_id)).toEqual(['A', 'A', id, id, 'B', null])
    expect(await db.outbox.get(`stays:${id}`)).toMatchObject({
      base_version: null, data: { trip_id: T, place_id: 'p-faro', position: 1, nights: 2 },
    })
    expect(await db.places.get('p-faro')).toBeDefined()
    expect(await db.outbox.get('places:p-faro')).toBeUndefined()
    expect((await db.outbox.get(`days:d3`))?.data).toEqual({ position: 4 })
    expect((await db.outbox.get('trips:' + T))?.data).toEqual({ end_date: '2026-12-06' })
    const tables = await tableOrder()
    expect(tables.indexOf('stays')).toBeLessThan(tables.indexOf('days'))
  })

  it('creates a stay at the end: its days go before the first day of a following stay, else at the end', async () => {
    await seedStays()
    const id = await writeCreateStay(db, T, sPlace('p-faro', 'Faro'), 1, undefined, false)
    expect((await readStays(db, T)).map((s) => s.position)).toEqual([0, 1, 2])
    const days = await readDays(db, T)
    expect(days.map((d) => d.stay_id)).toEqual(['A', 'A', 'B', null, id])
  })

  it('fills the stay-less days before adding days: d4 is taken, one extra night appends a day, stops stay', async () => {
    await seedStays()
    await db.stops.put(stop('s4', 'd4', 0))
    const id = await writeCreateStay(db, T, sPlace('p-faro', 'Faro'), 2)
    const days = await readDays(db, T)
    expect(days.map((d) => [d.id, d.stay_id])).toEqual([['d1', 'A'], ['d2', 'A'], ['d3', 'B'], ['d4', id], [days[4].id, id]])
    expect(days.map((d) => d.position)).toEqual([0, 1, 2, 3, 4])
    expect((await db.stops.get('s4'))?.day_id).toBe('d4')
    expect((await readStays(db, T)).map((s) => [s.id === id ? 'new' : s.id, s.position])).toEqual([['A', 0], ['B', 1], ['new', 2]])
    expect((await db.outbox.get('days:d4'))?.data).toEqual({ stay_id: id })
    expect((await db.outbox.get('trips:' + T))?.data).toEqual({ end_date: '2026-12-05' })
    const tables = await tableOrder()
    expect(tables.indexOf('stays')).toBeLessThan(tables.indexOf('days'))
  })

  it('fills only as many stay-less days as there are nights and takes the position after the stays before them', async () => {
    await seedStays()
    await db.days.bulkPut([day('d4', 3, { stay_id: null }), day('d5', 4, { stay_id: null })])
    await db.trips.update(T, { end_date: '2026-12-05' })
    const id = await writeCreateStay(db, T, sPlace('p-faro', 'Faro'), 1)
    expect((await readDays(db, T)).map((d) => d.stay_id)).toEqual(['A', 'A', 'B', id, null])
    expect((await readStays(db, T)).map((s) => s.position)).toEqual([0, 1, 2])
    expect((await db.outbox.get('trips:' + T))).toBeUndefined()
  })

  it('does not fill a travel day covered by a transport booking', async () => {
    await seedStays()
    await db.days.bulkPut([day('d4', 3, { stay_id: null }), day('d5', 4, { stay_id: null })])
    await db.places.bulkPut([
      { id: 'ham', version: 1, name: 'Hamburg', longitude: 10, latitude: 53.5, timezone: 'Europe/Berlin', deleted_at: null },
      { id: 'pek', version: 1, name: 'Beijing', longitude: 116, latitude: 39.9, timezone: 'Asia/Shanghai', deleted_at: null },
    ])
    // Dec 4 17:40 Berlin -> Dec 5 10:55 Beijing: d4 is the overnight departure day, d5 the arrival day.
    await db.bookings.put({
      id: 'f1', version: 1, trip_id: T, type: 'flight', starts_at: '2026-12-04T16:40:00Z', ends_at: '2026-12-05T02:55:00Z',
      start_place_id: 'ham', end_place_id: 'pek', details: {}, deleted_at: null,
    })
    const id = await writeCreateStay(db, T, sPlace('p-faro', 'Faro'), 1)
    const days = await readDays(db, T)
    expect(days.map((d) => d.stay_id)).toEqual(['A', 'A', 'B', null, null, id])
  })

  it('an undated trip appends the days', async () => {
    await seedStays()
    await db.trips.update(T, { start_date: null, end_date: null })
    const id = await writeCreateStay(db, T, sPlace('p-faro', 'Faro'), 1)
    expect((await readDays(db, T)).map((d) => d.stay_id)).toEqual(['A', 'A', 'B', null, id])
  })

  it('changing the nights notifies the outbox listeners only after the transaction, never inside it', async () => {
    await seedStays()
    const seen: Array<boolean> = []
    const off = onOutboxWrite(() => seen.push(Dexie.currentTransaction != null))
    try {
      await writeSetStayNights(db, 'A', 3)
      await writeSetStayNights(db, 'A', 1)
    } finally {
      off()
    }
    // A listener that starts async work (the sync engine) must not run inside the write transaction:
    // real IndexedDB commits it early (PrematureCommitError) while that work is pending.
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((inside) => !inside)).toBe(true)
  })

  it('steps the nights by a delta against the stored stay, so taps before a re-render each count', async () => {
    await seedStays()
    await Promise.all([1, 2, 3, 4, 5].map(() => writeStepStayNights(db, 'A', 1)))
    expect((await readStays(db, T))[0].nights).toBe(7)
    expect((await readDays(db, T)).filter((d) => d.stay_id === 'A')).toHaveLength(7)
    await Promise.all([1, 2, 3].map(() => writeStepStayNights(db, 'A', -1)))
    expect((await readStays(db, T))[0].nights).toBe(4)
  })

  it('clamps stepped nights to 1..max', async () => {
    await seedStays()
    await Promise.all([1, 2, 3, 4].map(() => writeStepStayNights(db, 'A', -1)))
    expect((await readStays(db, T))[0].nights).toBe(1)
    await writeStepStayNights(db, 'A', 10_000)
    expect((await readStays(db, T))[0].nights).toBe(365)
  })

  it('nights + adds days after the stay last day; nights - removes its last days with their unsynced stops', async () => {
    await seedStays()
    await writeSetStayNights(db, 'A', 3)
    let days = await readDays(db, T)
    expect(days.map((d) => d.stay_id)).toEqual(['A', 'A', 'A', 'B', null])
    expect(days.map((d) => d.position)).toEqual([0, 1, 2, 3, 4])
    expect((await readStays(db, T))[0].nights).toBe(3)
    expect((await db.outbox.get('stays:A'))?.data).toEqual({ nights: 3 })
    expect((await db.outbox.get('trips:' + T))?.data).toEqual({ end_date: '2026-12-05' })

    const newDay = days[2].id
    const stopId = await writeAddStop(db, newDay, sPlace('p-x', 'X'))
    await writeSetStayNights(db, 'A', 1)
    days = await readDays(db, T)
    expect(days.map((d) => [d.id, d.position])).toEqual([['d1', 0], ['d3', 1], ['d4', 2]])
    // The unsynced day and its unsynced stop were never pushed.
    expect(await db.outbox.get(`days:${newDay}`)).toBeUndefined()
    expect(await db.outbox.get(`stops:${stopId}`)).toBeUndefined()
    // The synced day d2 (with its stop s2) is deleted; the server removes its stops itself.
    expect(await db.outbox.get('days:d2')).toMatchObject({ deleted: true })
    expect((await db.outbox.get('days:d3'))?.data).toEqual({ position: 1 })
    expect((await db.outbox.get('trips:' + T))?.data).toEqual({ end_date: '2026-12-03' })
    expect((await readStays(db, T))[0].days.map((d) => d.id)).toEqual(['d1'])
  })

  it('lowering nights with keepDays detaches the last day and keeps its title, stops and lodging', async () => {
    await seedStays()
    await db.days.update('d2', { title: 'Sintra', lodging_id: 'L' })
    await db.stops.put(stop('s2', 'd2', 0))
    const before = await order()
    await writeSetStayNights(db, 'A', 1, true)
    expect(await order()).toEqual(before.map(([id, position, stayId]) => [id, position, id === 'd2' ? null : stayId]))
    expect(await db.days.get('d2')).toMatchObject({ title: 'Sintra', lodging_id: 'L', stay_id: null })
    expect((await db.stops.get('s2'))?.day_id).toBe('d2')
    expect((await db.outbox.get('days:d2'))?.data).toEqual({ stay_id: null })
    expect(await db.outbox.get('days:d2')).toMatchObject({ deleted: false })
    expect((await db.outbox.get('stays:A'))?.data).toEqual({ nights: 1 })
    expect(await db.outbox.get('trips:' + T)).toBeUndefined()
    expect((await readStays(db, T))[0].days.map((d) => d.id)).toEqual(['d1'])
  })

  it('nights + after keeping a day adds the new day before it, so the stay stays in one block', async () => {
    await seedStays()
    await writeSetStayNights(db, 'A', 1, true)
    await writeSetStayNights(db, 'A', 2)
    const days = await readDays(db, T)
    expect(days.map((d) => d.stay_id)).toEqual(['A', 'A', null, 'B', null])
    expect(days[2].id).toBe('d2')
  })

  const lodgingOfDays = async () => (await readDays(db, T)).map((d) => d.lodging_id)

  it('keeping a day drops its lodging when a remaining day of the stay sleeps there, so nights + leaves it consecutive', async () => {
    await seedStays()
    await writeSetStayNights(db, 'A', 3)
    const third = (await readDays(db, T))[2].id
    for (const id of ['d1', 'd2', third]) await db.days.update(id, { lodging_id: 'L' })
    await writeSetStayNights(db, 'A', 2, true)
    expect((await db.days.get(third))?.lodging_id).toBeNull()
    await writeSetStayNights(db, 'A', 3)
    expect((await readDays(db, T))[3].id).toBe(third)
    expect(await lodgingOfDays()).toEqual(['L', 'L', null, null, null, null])
    expect((await db.outbox.get(`days:${third}`))?.data).toMatchObject({ stay_id: null, lodging_id: null })
  })

  it('keeping a day also frees later days of a lodging it shares with the stay, which would else be cut off', async () => {
    await seedStays()
    for (const id of ['d1', 'd2', 'd3']) await db.days.update(id, { lodging_id: 'L' })
    await writeSetStayNights(db, 'A', 1, true)
    expect(await lodgingOfDays()).toEqual(['L', null, null, null])
    expect((await db.days.get('d3'))?.stay_id).toBe('B')
  })

  it('nights + on a stay without days puts them before the next stay with days', async () => {
    await seedStays()
    await db.stays.put(stay('E', 'p-s3', 1, 1))
    await db.stays.update('B', { position: 2 })
    await writeSetStayNights(db, 'E', 2)
    expect((await readDays(db, T)).map((d) => d.stay_id)).toEqual(['A', 'A', 'E', 'E', 'B', null])
  })

  it('moving a stay moves its whole day block and renumbers', async () => {
    await seedStays()
    await writeMoveStay(db, 'B', 0)
    expect((await readStays(db, T)).map((s) => [s.id, s.position])).toEqual([['B', 0], ['A', 1]])
    expect(await order()).toEqual([['d3', 0, 'B'], ['d1', 1, 'A'], ['d2', 2, 'A'], ['d4', 3, null]])
    expect((await db.outbox.get('stays:B'))?.data).toEqual({ position: 0 })
    expect((await db.outbox.get('stays:A'))?.data).toEqual({ position: 1 })
    await writeMoveStay(db, 'B', 1)
    // B's block goes before the next stay's days, else at the end (after the detached d4), like the server.
    expect((await order()).map((r) => r[0])).toEqual(['d1', 'd2', 'd4', 'd3'])
  })

  it('moving a lodged stay queues stay and day positions only and leaves the lodgings unchanged', async () => {
    await seedStays()
    for (const id of ['d1', 'd2']) await db.days.update(id, { lodging_id: 'L' })
    await writeMoveStay(db, 'B', 0)
    const queued = (await db.outbox.toArray()).map((e) => [e.key, e.data]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))
    expect(queued).toEqual([
      ['days:d1', { position: 1 }],
      ['days:d2', { position: 2 }],
      ['days:d3', { position: 0 }],
      ['stays:A', { position: 1 }],
      ['stays:B', { position: 0 }],
    ])
    expect(await lodgingOfDays()).toEqual([null, 'L', 'L', null])
  })

  it('moving a stay makes its day position entries wait on the stay entry', async () => {
    await seedStays()
    await writeMoveStay(db, 'B', 0)
    const days = (await db.outbox.toArray()).filter((e) => e.table === 'days')
    expect(days.length).toBe(3)
    for (const e of days) expect(e.after).toEqual(['stays:B'])
  })

  it('deleting a stay without its days detaches them', async () => {
    await seedStays()
    await writeDeleteStay(db, 'A', false)
    expect((await readStays(db, T)).map((s) => [s.id, s.position])).toEqual([['B', 0]])
    expect((await readDays(db, T)).map((d) => d.stay_id)).toEqual([null, null, 'B', null])
    expect(await db.outbox.get('stays:A')).toMatchObject({ deleted: true })
    expect((await db.outbox.get('days:d1'))?.data).toEqual({ stay_id: null })
    expect(await db.outbox.get('days:d1')).toMatchObject({ deleted: false })
  })

  it('deleting a stay with its days removes the days and shifts the rest', async () => {
    await seedStays()
    await writeDeleteStay(db, 'A', true)
    expect(await order()).toEqual([['d3', 0, 'B'], ['d4', 1, null]])
    expect(await db.outbox.get('days:d1')).toMatchObject({ deleted: true })
    expect(await db.outbox.get('days:d2')).toMatchObject({ deleted: true })
    expect((await db.outbox.get('trips:' + T))?.data).toEqual({ end_date: '2026-12-02' })
    expect((await readStays(db, T)).map((s) => [s.id, s.position])).toEqual([['B', 0]])
  })

  it('deleting one day of a stay lowers its nights in the same write', async () => {
    await seedStays()
    await writeDeleteDay(db, 'd2')
    expect((await db.outbox.get('stays:A'))?.data).toEqual({ nights: 1 })
    expect((await readStays(db, T)).map((s) => [s.id, s.nights, s.days.length])).toEqual([['A', 1, 1], ['B', 1, 1]])
  })

  it("deleting a stay's only day deletes the stay too and renumbers the stays", async () => {
    await seedStays()
    await writeDeleteDay(db, 'd3')
    expect(await db.outbox.get('stays:B')).toMatchObject({ deleted: true })
    expect((await readStays(db, T)).map((s) => [s.id, s.position])).toEqual([['A', 0]])
    await writeDeleteDay(db, 'd1')
    await writeDeleteDay(db, 'd2')
    expect(await db.outbox.get('stays:A')).toMatchObject({ deleted: true })
  })

  it('deleting a detached day touches no stay', async () => {
    await seedStays()
    await writeDeleteDay(db, 'd4')
    expect(await db.outbox.get('stays:A')).toBeUndefined()
    expect(await db.outbox.get('stays:B')).toBeUndefined()
  })

  it('deleting a never-synced stay with its days leaves nothing queued', async () => {
    await seedStays()
    const id = await writeCreateStay(db, T, sPlace('p-faro', 'Faro'), 2, undefined, false)
    await writeDeleteStay(db, id, true)
    expect(await db.outbox.get(`stays:${id}`)).toBeUndefined()
    expect((await db.outbox.toArray()).filter((e) => e.table === 'days' && e.base_version === null)).toEqual([])
    expect((await readDays(db, T)).map((d) => d.position)).toEqual([0, 1, 2, 3])
  })

  it('deleting a never-synced stay without days keeps its days with stay_id null in their create', async () => {
    await seedStays()
    const id = await writeCreateStay(db, T, sPlace('p-faro', 'Faro'), 1, undefined, false)
    const dayId = (await readStays(db, T)).find((s) => s.id === id)!.days[0].id
    await writeDeleteStay(db, id, false)
    expect(await db.outbox.get(`stays:${id}`)).toBeUndefined()
    expect((await db.outbox.get(`days:${dayId}`))?.data.stay_id).toBeNull()
  })

  it('city trip creation makes a first stay covering the generated days; extending dates appends to the last stay', async () => {
    const lisbon = sPlace('p-lis', 'Lisbon')
    await writeCreateTripWithDestination(
      db, { id: 'ct', title: 'L', travel_style: 'city_trip', start_date: '2026-12-01', end_date: '2026-12-04' }, lisbon,
    )
    const stays = await readStays(db, 'ct')
    expect(stays).toHaveLength(1)
    expect(stays[0]).toMatchObject({ place_id: 'p-lis', nights: 4, position: 0 })
    expect(stays[0].days).toHaveLength(4)
    const outbox = await db.outbox.toArray()
    expect(outbox.find((e) => e.table === 'stays')!.data).toMatchObject({ trip_id: 'ct', place_id: 'p-lis', nights: 4 })
    await writePatchTrip(db, 'ct', { end_date: '2026-12-06' })
    const after = (await readStays(db, 'ct'))[0]
    expect(after.days).toHaveLength(6)
    expect(after.nights).toBe(6)
    expect(after.nights).toBe(after.days.length)
    expect((await db.outbox.get(`stays:${after.id}`))?.data).toMatchObject({ nights: 6 })
  })

  it('road trips get no stay on creation', async () => {
    await writeCreateTripWithDestination(
      db, { id: 'rt2', title: 'R', travel_style: 'road_trip', start_date: '2026-12-01', end_date: '2026-12-02' }, sPlace('p-lis', 'Lisbon'),
    )
    expect(await readStays(db, 'rt2')).toEqual([])
  })

  it('rejects fewer than one night, or a fraction, before writing anything', async () => {
    await seedStays()
    for (const n of [0, -1, 1.5, Number.NaN]) {
      await expect(writeCreateStay(db, T, sPlace('p-faro', 'Faro'), n)).rejects.toBeInstanceOf(RangeError)
    }
    expect(await db.outbox.count()).toBe(0)
    expect(await db.places.get('p-faro')).toBeUndefined()
  })

  it('rejects more than the backend limit of 365 nights, before writing anything', async () => {
    await seedStays()
    for (const n of [366, 1000]) {
      await expect(writeCreateStay(db, T, sPlace('p-faro', 'Faro'), n)).rejects.toBeInstanceOf(RangeError)
      await expect(writeSetStayNights(db, 'A', n)).rejects.toBeInstanceOf(RangeError)
    }
    expect(await db.outbox.count()).toBe(0)
    expect((await readStays(db, T)).find((s) => s.id === 'A')?.nights).toBe(2)
    expect((await readDays(db, T)).length).toBe(4)
  })

  it('queues the final position of every stay that shifted', async () => {
    await seedStays()
    const x = await writeCreateStay(db, T, sPlace('p-faro', 'Faro'), 1, 1, false)
    const y = await writeCreateStay(db, T, sPlace('p-oporto', 'Porto'), 1, 0, false)
    expect((await readStays(db, T)).map((s) => s.id)).toEqual([y, 'A', x, 'B'])
    expect((await db.outbox.get(`stays:${x}`))?.data.position).toBe(2)
    expect((await db.outbox.get(`stays:${y}`))?.data.position).toBe(0)
    expect((await db.outbox.get('stays:A'))?.data).toEqual({ position: 1 })
    expect((await db.outbox.get('stays:B'))?.data).toEqual({ position: 3 })
  })

  it('refuses a viewer for every stay write', async () => {
    await seedStays()
    await db.memberships.put({ trip_id: T, role: 'viewer' })
    await expect(writeCreateStay(db, T, sPlace('p-faro', 'Faro'), 1)).rejects.toBeInstanceOf(ForbiddenError)
    await expect(writeSetStayNights(db, 'A', 3)).rejects.toBeInstanceOf(ForbiddenError)
    await expect(writeMoveStay(db, 'B', 0)).rejects.toBeInstanceOf(ForbiddenError)
    await expect(writeDeleteStay(db, 'A', true)).rejects.toBeInstanceOf(ForbiddenError)
    expect(await db.outbox.count()).toBe(0)
  })

  describe('moving a day across a stay boundary', () => {
    const stayIds = async () => (await order()).map((r) => r[2])

    it('moving the last night of A later joins the next stay: A loses a night, B gains one', async () => {
      await seedStays()
      await db.days.update('d4', { stay_id: 'B' })
      await db.stays.update('B', { nights: 2 })
      await writeMoveDay(db, 'd2', 2)
      expect(await order()).toEqual([['d1', 0, 'A'], ['d3', 1, 'B'], ['d2', 2, 'B'], ['d4', 3, 'B']])
      expect((await db.stays.get('A'))?.nights).toBe(1)
      expect((await db.stays.get('B'))?.nights).toBe(3)
      expect((await db.outbox.get('days:d2'))?.data).toEqual({ position: 2, stay_id: 'B' })
      expect((await db.outbox.get('stays:A'))?.data).toEqual({ nights: 1 })
      expect((await db.outbox.get('stays:B'))?.data).toEqual({ nights: 3 })
    })

    it('moving the first night of B earlier into A joins A', async () => {
      await seedStays()
      await db.days.update('d4', { stay_id: 'B' })
      await db.stays.update('B', { nights: 2 })
      await writeMoveDay(db, 'd3', 1)
      expect(await stayIds()).toEqual(['A', 'A', 'A', 'B'])
      expect((await db.stays.get('A'))?.nights).toBe(3)
      expect((await db.stays.get('B'))?.nights).toBe(1)
    })

    it('a move along the boundary or inside its own stay changes no stay', async () => {
      await seedStays()
      await writeMoveDay(db, 'd1', 1)
      expect(await stayIds()).toEqual(['A', 'A', 'B', null])
      expect((await db.outbox.toArray()).filter((e) => e.table === 'stays')).toEqual([])
      expect((await db.outbox.get('days:d1'))?.data).toEqual({ position: 1 })
    })

    it('the only night of a stay moved into another stay removes the emptied stay, like deleting its last day', async () => {
      await seedStays()
      await db.days.update('d2', { stay_id: 'B' })
      await db.stays.update('A', { nights: 1 })
      await db.stays.update('B', { nights: 2 })
      await writeMoveDay(db, 'd1', 1)
      expect(await stayIds()).toEqual(['B', 'B', 'B', null])
      expect((await readStays(db, T)).map((s) => s.id)).toEqual(['B'])
      expect((await db.stays.get('B'))?.nights).toBe(3)
      expect((await db.stays.get('B'))?.position).toBe(0)
      expect((await db.outbox.get('days:d1'))?.data).toEqual({ position: 1, stay_id: 'B' })
      // The delete waits for the day change: pushed first it would detach the day and conflict with it.
      expect(await db.outbox.get('stays:A')).toMatchObject({ deleted: true, after: ['days:d1'] })
      expect((await db.stays.get('A'))?.deleted_at).toBeTruthy()
    })

    it('an emptied stay that was never pushed is forgotten, not queued', async () => {
      await seedStays()
      await db.days.update('d2', { stay_id: 'B' })
      await db.stays.delete('A')
      await enqueueChange(db, 'stays', 'A', { trip_id: T, place_id: 'p-s1', position: 0, nights: 1, notes: null })
      expect((await db.outbox.get('stays:A'))?.base_version).toBeNull()
      await writeMoveDay(db, 'd1', 1)
      expect(await db.outbox.get('stays:A')).toBeUndefined()
      expect((await db.outbox.get('days:d1'))?.data).toEqual({ position: 1, stay_id: 'B' })
    })

    it('the stay delete waits on the day entry, so a refused day change holds it', async () => {
      await seedStays()
      await db.days.update('d2', { stay_id: 'B' })
      await writeMoveDay(db, 'd1', 1)
      expect((await db.outbox.get('stays:A'))?.after).toEqual(['days:d1'])
    })

    it('a day leaving its stay for a spot with no stay around it becomes stayless instead of tearing the stay apart', async () => {
      await seedStays()
      await db.days.update('d1', { stay_id: null })
      await db.days.update('d3', { stay_id: 'A' })
      await db.days.update('d4', { stay_id: null })
      await db.stays.update('A', { nights: 2 })
      await db.stays.delete('B')
      await writeMoveDay(db, 'd3', 0)
      expect(await stayIds()).toEqual([null, null, 'A', null])
      expect((await db.stays.get('A'))?.nights).toBe(1)
      expect((await db.outbox.get('days:d3'))?.data).toEqual({ position: 0, stay_id: null })
    })

    it('the only night of a stay moved past another stay moves the stay with it', async () => {
      await seedStays()
      await db.days.update('d2', { stay_id: 'B' })
      await db.stays.update('A', { nights: 1 })
      await db.stays.update('B', { nights: 2 })
      await writeMoveDay(db, 'd1', 3)
      expect(await stayIds()).toEqual(['B', 'B', null, 'A'])
      expect((await readStays(db, T)).map((s) => s.id)).toEqual(['B', 'A'])
      expect((await db.outbox.get('days:d1'))?.data).toEqual({ position: 3 })
    })

    it('a day without a stay dropped between two nights of a stay joins it', async () => {
      await seedStays()
      await writeMoveDay(db, 'd4', 1)
      expect(await stayIds()).toEqual(['A', 'A', 'A', 'B'])
      expect((await db.stays.get('A'))?.nights).toBe(3)
    })
  })
})

describe('day absences', () => {
  const absence = (id: string, day_id: string, user_id: string, extra: Record<string, unknown> = {}) => ({
    id, version: 1, trip_id: T, day_id, user_id, created_at: NOW, updated_at: NOW, deleted_at: null, ...extra,
  })

  it('reads live absences of live days only', async () => {
    await db.days.put(day('d3', 2, { deleted_at: NOW }))
    await db.day_absences.bulkPut([
      absence('a1', 'd1', 'u1'),
      absence('a2', 'd2', 'u2', { deleted_at: NOW }),
      absence('a3', 'd3', 'u1'),
    ])
    expect(await readAbsences(db, T)).toEqual([{ id: 'a1', day_id: 'd1', user_id: 'u1' }])
  })

  it('marking absent queues an immutable create; marking present again tombstones it', async () => {
    await writeSetAbsent(db, 'd1', 'u1', true)
    const [row] = await readAbsences(db, T)
    expect(row).toMatchObject({ day_id: 'd1', user_id: 'u1' })
    expect(await db.outbox.get(`day_absences:${row.id}`)).toMatchObject({
      base_version: null, data: { trip_id: T, day_id: 'd1', user_id: 'u1' },
    })
    // A second absent for the same pair does not queue another row.
    await writeSetAbsent(db, 'd1', 'u1', true)
    expect(await readAbsences(db, T)).toHaveLength(1)
    // Not synced yet: toggling back just forgets the create.
    await writeSetAbsent(db, 'd1', 'u1', false)
    expect(await readAbsences(db, T)).toEqual([])
    expect(await db.outbox.count()).toBe(0)
  })

  it('deleting a synced absence queues a tombstone', async () => {
    await db.day_absences.put(absence('a1', 'd1', 'u1'))
    await writeSetAbsent(db, 'd1', 'u1', false)
    expect(await readAbsences(db, T)).toEqual([])
    expect(await db.outbox.get('day_absences:a1')).toMatchObject({ deleted: true, base_version: 1 })
  })

  it('refuses a viewer', async () => {
    await db.memberships.put({ trip_id: T, role: 'viewer' })
    await expect(writeSetAbsent(db, 'd1', 'u1', true)).rejects.toBeInstanceOf(ForbiddenError)
    expect(await db.outbox.count()).toBe(0)
  })
})

describe('guardedTransaction (rumbo-11y.106)', () => {
  beforeEach(async () => {
    db = new RumboDb(`gt-${Math.random()}`)
    await db.trips.put(trip(T))
    await db.memberships.put({ trip_id: T, role: 'editor' })
  })

  it('resolves the role before the transaction opens and composes writes', async () => {
    const inTx: boolean[] = []
    const get = db.memberships.get.bind(db.memberships)
    db.memberships.get = ((...a: Parameters<typeof get>) => {
      inTx.push(Dexie.currentTransaction != null)
      return get(...a)
    }) as typeof db.memberships.get
    await guardedTransaction(db, T, 'editor', async (tx) => {
      await tx.addDay(T)
      await tx.addDay(T)
    })
    expect(inTx).toEqual([false])
    expect((await readDays(db, T)).length).toBe(2)
  })

  it('refuses a viewer and writes nothing', async () => {
    await db.memberships.put({ trip_id: T, role: 'viewer' })
    await expect(guardedTransaction(db, T, 'editor', async (tx) => tx.addDay(T))).rejects.toBeInstanceOf(
      ForbiddenError,
    )
    expect(await db.outbox.count()).toBe(0)
  })

  it('refuses an editor where an owner is needed', async () => {
    await expect(guardedTransaction(db, T, 'owner', async (tx) => tx.addDay(T))).rejects.toBeInstanceOf(
      ForbiddenError,
    )
  })

  it('rolls back every write when a later step throws', async () => {
    await expect(
      guardedTransaction(db, T, 'editor', async (tx) => {
        await tx.addDay(T)
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(await db.outbox.count()).toBe(0)
  })
})

describe('lodgings', () => {
  const lPlace = (id: string, name: string) => ({
    id, name, longitude: -9, latitude: 38, address: null, country_code: 'PT', timezone: 'Europe/Lisbon', category: 'hotel',
  })
  const lodging = (id: string, place_id: string, extra: Record<string, unknown> = {}) => ({
    id, version: 1, trip_id: T, place_id, booking_id: null, notes: null, deleted_at: null, ...extra,
  })

  /** Days d1..d3 (d1, d2 sleep at L1) and a stay-less d4. */
  async function seedLodgings() {
    await db.days.clear()
    await db.stops.clear()
    await db.days.bulkPut([
      day('d1', 0, { lodging_id: 'L1' }), day('d2', 1, { lodging_id: 'L1' }), day('d3', 2), day('d4', 3),
    ])
    await db.lodgings.put(lodging('L1', 'p-s1'))
  }

  it('reads lodgings with place and live days, hiding tombstones and lodgings without place', async () => {
    await seedLodgings()
    await db.lodgings.put({ ...lodging('L2', 'p-s2'), deleted_at: NOW })
    await db.lodgings.put(lodging('L3', 'p-missing'))
    const all = await readLodgings(db, T)
    expect(all.map((l) => [l.id, l.place.name, l.days.map((d) => d.id)])).toEqual([['L1', 'Lisbon', ['d1', 'd2']]])
    expect((await readDays(db, T)).map((d) => d.lodging_id)).toEqual(['L1', 'L1', null, null])
  })

  it('adds a lodging: caches the place, queues lodging before days, works while offline', async () => {
    await seedLodgings()
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    const id = await writeAddLodging(db, T, lPlace('p-hotel', 'Hotel Sol'), ['d3', 'd4'], { notes: 'late check-in', bookingId: 'b1' })
    expect(await db.places.get('p-hotel')).toBeDefined()
    expect(await db.outbox.get('places:p-hotel')).toBeUndefined()
    expect(await db.outbox.get(`lodgings:${id}`)).toMatchObject({
      base_version: null,
      data: { trip_id: T, place_id: 'p-hotel', booking_id: 'b1', notes: 'late check-in' },
    })
    expect((await db.outbox.get('days:d3'))?.data).toEqual({ lodging_id: id })
    expect((await db.outbox.get('days:d4'))?.data).toEqual({ lodging_id: id })
    const tables = (await db.outbox.toArray()).map((e) => e.table).sort((a, b) => SYNC_TABLES.indexOf(a) - SYNC_TABLES.indexOf(b))
    expect(tables.indexOf('lodgings')).toBeLessThan(tables.indexOf('days'))
    expect((await readLodgings(db, T)).map((l) => [l.id === id ? 'new' : l.id, l.days.length])).toEqual([['L1', 2], ['new', 2]])
    vi.restoreAllMocks()
  })

  it('moving the last night of a lodging later splits it: a fresh lodging goes out with the day position', async () => {
    await seedLodgings()
    await db.days.update('d3', { lodging_id: 'L1' })
    await writeMoveDay(db, 'd3', 3)
    const days = await readDays(db, T)
    expect(days.map((d) => d.id)).toEqual(['d1', 'd2', 'd4', 'd3'])
    const fresh = days[3].lodging_id as string
    expect(fresh).toBeTruthy()
    expect(fresh).not.toBe('L1')
    expect(days.map((d) => d.lodging_id)).toEqual(['L1', 'L1', null, fresh])
    expect(await db.outbox.get(`lodgings:${fresh}`)).toMatchObject({ base_version: null, data: { trip_id: T, place_id: 'p-s1', booking_id: null } })
    expect((await db.outbox.get('days:d3'))?.data).toMatchObject({ position: 3, lodging_id: fresh })
    expect((await db.outbox.get('days:d3'))?.releasesLodging).toBeUndefined()
    expect(await db.outbox.get('days:d1')).toBeUndefined()
  })

  it('moving a free day into a lodging splits it and moves the later nights to a fresh lodging first', async () => {
    await seedLodgings()
    await writeMoveDay(db, 'd4', 1)
    const days = await readDays(db, T)
    expect(days.map((d) => d.id)).toEqual(['d1', 'd4', 'd2', 'd3'])
    const fresh = days[2].lodging_id as string
    expect(days.map((d) => d.lodging_id)).toEqual(['L1', null, fresh, null])
    expect(fresh).not.toBe('L1')
    expect((await db.outbox.get('days:d2'))?.data).toMatchObject({ lodging_id: fresh })
    expect((await db.outbox.get('days:d4'))?.data).toEqual({ position: 1 })
    expect((await readLodgings(db, T)).map((l) => l.days.length)).toEqual([1, 1])
  })

  it('moving a day inside a lodging, or past its edge without breaking it, splits nothing', async () => {
    await seedLodgings()
    await writeMoveDay(db, 'd1', 1)
    await writeMoveDay(db, 'd4', 0)
    expect((await readDays(db, T)).map((d) => d.lodging_id)).toEqual([null, 'L1', 'L1', null])
    expect((await db.outbox.toArray()).filter((e) => e.table === 'lodgings')).toEqual([])
  })

  it('moving a day to another lodging deletes the lodging it leaves empty', async () => {
    await seedLodgings()
    const id = await writeAddLodging(db, T, lPlace('p-hotel', 'Hotel Sol'), ['d1', 'd2'])
    expect(await db.outbox.get('lodgings:L1')).toMatchObject({ deleted: true })
    expect((await readLodgings(db, T)).map((l) => l.id)).toEqual([id])
  })

  it('updates place, notes, booking and days of a lodging', async () => {
    await seedLodgings()
    await writeUpdateLodging(db, 'L1', { place: lPlace('p-new', 'Camping Sea'), notes: 'n', bookingId: 'b2', dayIds: ['d2', 'd3'] })
    expect((await db.outbox.get('lodgings:L1'))?.data).toEqual({ place_id: 'p-new', notes: 'n', booking_id: 'b2' })
    expect((await db.outbox.get('days:d1'))?.data).toEqual({ lodging_id: null })
    expect((await db.outbox.get('days:d3'))?.data).toEqual({ lodging_id: 'L1' })
    expect(await db.outbox.get('days:d2')).toBeUndefined()
    expect((await readLodgings(db, T))[0].days.map((d) => d.id)).toEqual(['d2', 'd3'])
    expect(await db.places.get('p-new')).toBeDefined()
  })

  it('refuses days of another trip and an empty day list', async () => {
    await seedLodgings()
    await expect(writeAddLodging(db, T, lPlace('p-h', 'H'), ['nope'])).rejects.toThrow(RangeError)
    await expect(writeUpdateLodging(db, 'L1', { dayIds: [] })).rejects.toThrow(RangeError)
  })

  it('deleting a lodging tombstones it and clears its days lodging_id', async () => {
    await seedLodgings()
    await writeDeleteLodging(db, 'L1')
    expect(await db.outbox.get('lodgings:L1')).toMatchObject({ deleted: true })
    expect((await db.outbox.get('days:d1'))?.data).toEqual({ lodging_id: null })
    expect((await db.outbox.get('days:d2'))?.data).toEqual({ lodging_id: null })
    expect(await readLodgings(db, T)).toEqual([])
  })

  it('deleting a day keeps a lodging with other days, deleting the last day deletes the lodging', async () => {
    await seedLodgings()
    await writeDeleteDay(db, 'd1')
    expect(await db.outbox.get('lodgings:L1')).toBeUndefined()
    await writeDeleteDay(db, 'd2')
    expect(await db.outbox.get('lodgings:L1')).toMatchObject({ deleted: true })
    expect(await readLodgings(db, T)).toEqual([])
  })

  it('removing the last days through the nights stepper deletes the lodging', async () => {
    await seedLodgings()
    await db.stays.put({ id: 'A', version: 1, trip_id: T, place_id: 'p-s1', position: 0, nights: 4, notes: null, deleted_at: null })
    for (const id of ['d1', 'd2', 'd3', 'd4']) await db.days.update(id, { stay_id: 'A' })
    await writeSetStayNights(db, 'A', 2)
    await writeSetStayNights(db, 'A', 1)
    await writeSetStayNights(db, 'A', 1)
    expect((await readLodgings(db, T)).map((l) => l.days.map((d) => d.id))).toEqual([['d1']])
    await writeDeleteStay(db, 'A', true)
    expect(await db.outbox.get('lodgings:L1')).toMatchObject({ deleted: true })
  })

  describe('taking nights from the middle of a lodging', () => {
    /** d1..d5 all sleep at L1 (booking b1, notes 'n'). */
    async function seedFive() {
      await db.days.clear()
      await db.stops.clear()
      await db.days.bulkPut([0, 1, 2, 3, 4].map((i) => day(`d${i + 1}`, i, { lodging_id: 'L1' })))
      await db.lodgings.put(lodging('L1', 'p-s1', { booking_id: 'b1', notes: 'n' }))
    }
    const lodgingOf = async (id: string) => (await readDays(db, T)).find((d) => d.id === id)?.lodging_id
    /** The day changes marked for an ordered push, farthest day first (sync.ts sorts on this, see syncLodgingSplit.test.ts). */
    const dayOrder = async () =>
      (await db.outbox.toArray()).filter((e) => e.table === 'days' && e.releasesLodging !== undefined).sort((a, b) => (b.releasesLodging ?? 0) - (a.releasesLodging ?? 0)).map((e) => e.id)
    const groups = async () => (await readLodgings(db, T)).map((l) => l.days.map((d) => d.id)).sort()

    it('adding a lodging for a middle night splits the old one: the later nights get a fresh row without the booking', async () => {
      await seedFive()
      const camp = await writeAddLodging(db, T, lPlace('p-camp', 'Camping Sea'), ['d3'])
      const fresh = (await db.outbox.toArray()).find((e) => e.table === 'lodgings' && e.id !== camp)!
      expect(fresh).toMatchObject({ base_version: null, data: { trip_id: T, place_id: 'p-s1', booking_id: null, notes: 'n' } })
      expect(await lodgingOf('d1')).toBe('L1')
      expect(await lodgingOf('d2')).toBe('L1')
      expect(await lodgingOf('d3')).toBe(camp)
      expect(await lodgingOf('d4')).toBe(fresh.id)
      expect(await lodgingOf('d5')).toBe(fresh.id)
      expect(await db.outbox.get('lodgings:L1')).toBeUndefined()
      // Every lodging keeps consecutive days and none is left without days.
      expect(await groups()).toEqual([['d1', 'd2'], ['d3'], ['d4', 'd5']])
    })

    it('queues the day changes farthest first so the server never sees a split lodging', async () => {
      await seedFive()
      await writeAddLodging(db, T, lPlace('p-camp', 'Camping Sea'), ['d3'])
      expect(await dayOrder()).toEqual(['d5', 'd4', 'd3'])
    })

    it('moving another lodging onto a middle night with writeUpdateLodging splits the old one the same way', async () => {
      await seedFive()
      await db.days.put(day('d6', 5, { lodging_id: 'L2' }))
      await db.lodgings.put(lodging('L2', 'p-s2'))
      await writeUpdateLodging(db, 'L2', { dayIds: ['d3'] })
      const fresh = (await db.outbox.toArray()).find((e) => e.table === 'lodgings' && e.id !== 'L2')!
      expect(fresh.data).toMatchObject({ place_id: 'p-s1', booking_id: null, notes: 'n' })
      expect(await lodgingOf('d3')).toBe('L2')
      expect(await lodgingOf('d4')).toBe(fresh.id)
      expect(await lodgingOf('d5')).toBe(fresh.id)
      expect(await lodgingOf('d6')).toBeNull()
      expect(await groups()).toEqual([['d1', 'd2'], ['d3'], ['d4', 'd5']])
    })

    it('taking the last night does not split', async () => {
      await seedFive()
      await writeAddLodging(db, T, lPlace('p-camp', 'Camping Sea'), ['d5'])
      expect((await db.outbox.toArray()).filter((e) => e.table === 'lodgings')).toHaveLength(1)
    })

    it('two separate middle nights give every night its own row, the booking staying on the first', async () => {
      await seedFive()
      await writeAddLodging(db, T, lPlace('p-camp', 'Camping Sea'), ['d2'])
      await writeAddLodging(db, T, lPlace('p-camp2', 'Camping Two'), ['d4'])
      expect(await groups()).toEqual([['d1'], ['d2'], ['d3'], ['d4'], ['d5']])
      expect(await db.outbox.get('lodgings:L1')).toBeUndefined()
      expect((await db.lodgings.get('L1'))?.booking_id).toBe('b1')
    })
  })

  it('a viewer cannot write lodgings', async () => {
    await seedLodgings()
    await db.memberships.put({ trip_id: T, role: 'viewer' })
    await expect(writeAddLodging(db, T, lPlace('p-h', 'H'), ['d3'])).rejects.toBeInstanceOf(ForbiddenError)
    await expect(writeDeleteLodging(db, 'L1')).rejects.toBeInstanceOf(ForbiddenError)
  })
})


describe('trip origin', () => {
  const hamburg = {
    id: 'p-ham', name: 'Hamburg', longitude: 10, latitude: 53.55, address: null,
    country_code: 'DE', timezone: 'Europe/Berlin', category: 'city',
  }
  const lisbon = { ...hamburg, id: 'p-lis', name: 'Lisbon', longitude: -9.1, latitude: 38.7, country_code: 'PT' }

  it('creates a trip with an origin: id queued, place cached not queued, joined on read (offline)', async () => {
    await writeCreateTripWithDestination(db, { id: 'o1', title: 'Lisbon', travel_style: 'road_trip' }, lisbon, hamburg)
    const { trip } = await readTrip(db, 'o1')
    expect(trip).toMatchObject({ origin_place_id: 'p-ham', origin: { id: 'p-ham', name: 'Hamburg' } })
    const outbox = await db.outbox.toArray()
    expect(outbox.find((e) => e.table === 'trips')!.data.origin_place_id).toBe('p-ham')
    expect(outbox.some((e) => e.table === 'places')).toBe(false)
  })

  it('a trip without an origin reads origin null', async () => {
    expect((await readTrip(db, T)).trip).toMatchObject({ origin_place_id: null, origin: null })
  })

  it('creates a multi-city trip with an origin', async () => {
    await writeCreateTripWithStays(db, { id: 'o2', title: 'X', travel_style: 'city_trip' }, [{ place: lisbon, nights: 2 }], hamburg)
    expect((await readTrip(db, 'o2')).trip?.origin?.name).toBe('Hamburg')
  })

  it('changes and clears the origin of an existing trip', async () => {
    await writePatchTripWithDestination(db, T, { origin_place_id: 'p-ham' }, null, hamburg)
    expect((await readTrip(db, T)).trip?.origin?.name).toBe('Hamburg')
    expect((await db.outbox.get(`trips:${T}`))?.data).toMatchObject({ origin_place_id: 'p-ham' })
    await writePatchTripWithDestination(db, T, { origin_place_id: null }, null)
    expect((await readTrip(db, T)).trip).toMatchObject({ origin_place_id: null, origin: null })
    expect((await db.outbox.get(`trips:${T}`))?.data).toMatchObject({ origin_place_id: null })
  })

  it('refuses a viewer changing the origin', async () => {
    await db.trips.put(trip('v', { origin_place_id: 'p-ham' }))
    await db.memberships.put({ trip_id: 'v', role: 'viewer' })
    await expect(writePatchTrip(db, 'v', { origin_place_id: null })).rejects.toBeInstanceOf(ForbiddenError)
    expect((await db.trips.get('v'))?.origin_place_id).toBe('p-ham')
  })

  it('reads origin legs (stop on one side) apart from stop legs, hiding legs of gone stops', async () => {
    await db.route_legs.bulkPut([
      { id: 'ol1', version: 1, deleted_at: null, trip_id: T, from_stop_id: null, to_stop_id: 's1', origin_end: 'start', mode: 'driving-car', distance_m: 5, duration_s: 6, geometry: [[1, 2], [3, 4]], toll_countries: [] },
      { id: 'ol2', version: 1, deleted_at: null, trip_id: T, from_stop_id: 's3', to_stop_id: null, origin_end: 'end', mode: 'driving-car', distance_m: 5, duration_s: 6, geometry: null, toll_countries: [] },
      { id: 'ol3', version: 1, deleted_at: null, trip_id: T, from_stop_id: 'gone', to_stop_id: null, origin_end: 'end', mode: null, distance_m: null, duration_s: null, geometry: null, toll_countries: [] },
    ] as never[])
    const legs = await readOriginLegs(db, T)
    expect(legs.map((l) => [l.origin_end, l.stop_id])).toEqual([['start', 's1'], ['end', 's3']])
    expect(await readLegs(db, T)).toEqual([])
  })

  it('keeps toll countries and the low-emission zone snapshot of origin legs', async () => {
    const zones = [{ osm_ref: 'relation/1', name: 'Umweltzone München', country_code: 'DE', website: null }]
    await db.route_legs.bulkPut([
      { id: 'ol1', version: 1, deleted_at: null, trip_id: T, from_stop_id: null, to_stop_id: 's1', origin_end: 'start', mode: 'drive', distance_m: 5, duration_s: 6, geometry: null, toll_countries: ['AT'], low_emission_zones: zones },
      { id: 'ol2', version: 1, deleted_at: null, trip_id: T, from_stop_id: 's3', to_stop_id: null, origin_end: 'end', mode: 'drive', distance_m: 5, duration_s: 6, geometry: null },
    ] as never[])
    const legs = await readOriginLegs(db, T)
    expect(legs[0]).toMatchObject({ toll_countries: ['AT'], low_emission_zones: zones })
    expect(legs[1]).toMatchObject({ toll_countries: [], low_emission_zones: null })
  })
})

describe('readLegs low-emission zones', () => {
  const row = (id: string, extra: Record<string, unknown>) => ({
    id, version: 1, trip_id: T, from_stop_id: 's1', to_stop_id: 's2', mode: 'drive', distance_m: 5, duration_s: 6,
    geometry: null, toll_countries: [], deleted_at: null, ...extra,
  })
  it('passes null, an empty list and a list through', async () => {
    const zones = [{ osm_ref: 'relation/1', name: 'Umweltzone Berlin', country_code: 'DE', website: null }]
    await db.route_legs.bulkPut([row('a', {}), row('b', { low_emission_zones: null }), row('c', { low_emission_zones: [] }), row('d', { low_emission_zones: zones })])
    const legs = await readLegs(db, T)
    const by = (id: string) => legs.find((l) => l.id === id)?.low_emission_zones
    expect(by('a')).toBeNull()
    expect(by('b')).toBeNull()
    expect(by('c')).toEqual([])
    expect(by('d')).toEqual(zones)
  })
})

describe('reconcileStayAfterTheirs', () => {
  const entry = (table: string, id: string, extra: Record<string, unknown> = {}) => ({
    key: `${table}:${id}`, table, id, seq: 1, base_version: 1, deleted: false, data: {}, rev: 1, before: null, ...extra,
  })

  it('holds entries that wait behind a day write it drops (queued split-drive Undo)', async () => {
    await db.stays.put({ id: 'st1', version: 2, trip_id: T, place_id: 'p-s1', position: 0, nights: 2, deleted_at: null } as never)
    await db.days.update('d1', { stay_id: 'st1' })
    // The day's queued stay move is dropped by 'theirs'; the lodging delete waits behind it.
    await db.outbox.bulkPut([
      entry('days', 'd1', { data: { stay_id: null }, before: { ...day('d1', 0), stay_id: 'st1' } }) as never,
      entry('lodgings', 'l1', { deleted: true, after: ['days:d1'] }) as never,
      entry('lodgings', 'l2', { deleted: true, after: ['lodgings:l1'] }) as never,
    ])
    await db.transaction('rw', [...db.tables], async () => {
      await reconcileStayAfterTheirs(db, 'st1')
    })
    expect(await db.outbox.get('days:d1')).toBeUndefined()
    expect((await db.outbox.get('lodgings:l1'))?.quarantined).toBe(true)
    expect((await db.outbox.get('lodgings:l2'))?.quarantined).toBe(true)
  })

  it.each([['d1', 'd2'], ['d2', 'd1']])('keeps a day entry waiting on %s held when its own stay link is dropped', async (a, b) => {
    await db.stays.put({ id: 'st1', version: 2, trip_id: T, place_id: 'p-s1', position: 0, nights: 2, deleted_at: null } as never)
    await db.days.update('d1', { stay_id: 'st1' })
    await db.days.update('d2', { stay_id: 'st1' })
    await db.outbox.bulkPut([
      entry('days', a, { data: { stay_id: null }, before: { ...day(a, 0), stay_id: 'st1' } }) as never,
      entry('days', b, { data: { stay_id: null, position: 5 }, before: { ...day(b, 1), stay_id: 'st1' }, after: [`days:${a}`] }) as never,
    ])
    await db.transaction('rw', [...db.tables], async () => {
      await reconcileStayAfterTheirs(db, 'st1')
    })
    expect(await db.outbox.get(`days:${a}`)).toBeUndefined()
    const held = await db.outbox.get(`days:${b}`)
    expect(held?.data).toEqual({ position: 5 })
    expect(held?.quarantined).toBe(true)
  })

  it('keeps a held day held when the renumbering gives it a new position', async () => {
    await db.stays.put({ id: 'st1', version: 2, trip_id: T, place_id: 'p-s1', position: 0, nights: 2, deleted_at: null } as never)
    await db.days.update('d1', { stay_id: 'st1' })
    await db.days.update('d2', { stay_id: 'st1', position: 7 })
    await db.outbox.bulkPut([
      entry('days', 'd1', { data: { stay_id: null }, before: { ...day('d1', 0), stay_id: 'st1' } }) as never,
      entry('days', 'd2', { data: { title: 'x' }, before: { ...day('d2', 1), stay_id: 'st1' }, after: ['days:d1'] }) as never,
    ])
    await db.transaction('rw', [...db.tables], async () => {
      await reconcileStayAfterTheirs(db, 'st1')
    })
    const held = await db.outbox.get('days:d2')
    expect(held?.data).toMatchObject({ title: 'x', position: 1 })
    expect(held?.quarantined).toBe(true)
    expect(held?.after).toEqual(['days:d1'])
  })
})
