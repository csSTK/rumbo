import { expect, test } from '@playwright/test'
import { type Change, FakeSyncServer } from './syncServer'

// Pure fixture tests (no page): vitest excludes e2e/**, so the fake server is checked here.

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID,
  title: 'Portugal',
  start_date: null,
  end_date: null,
  travel_style: 'road_trip',
  vehicle_profile: 'car',
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
}

function item(id: string, position: number, extra: Record<string, unknown> = {}) {
  return {
    id, version: 1, trip_id: TRIP_ID, title: id, category: null, quantity: null, assignee_user_id: null,
    checked_at: null, checked_by_user_id: null, position, created_at: NOW, updated_at: NOW, deleted_at: null,
    ...extra,
  }
}

function create(id: string, data: Record<string, unknown>): Change {
  return { table: 'checklist_items', id, base_version: null, deleted: false, data: { trip_id: TRIP_ID, ...data } }
}

/** Live titles of one position space in position order (shared items when `private` is false). */
function order(server: FakeSyncServer, priv = false) {
  return server.checklist_items
    .filter((r) => !r.deleted_at && (priv ? r.private_user_id === 'u1' : r.private_user_id == null))
    .sort((a, b) => (a.position as number) - (b.position as number))
    .map((r) => r.title)
}

test('a create at position 0 comes first and shifts the shared items down', () => {
  const server = new FakeSyncServer({ trip })
  server.checklist_items.push(item('Tent', 0), item('Stove', 1))

  const { results } = server.push([create('Torch', { title: 'Torch', position: 0 })])

  expect(results[0].status).toBe('applied')
  expect(order(server)).toEqual(['Torch', 'Tent', 'Stove'])
  expect(server.checklist_items.find((r) => r.id === 'Torch')).toMatchObject({ position: 0, version: 1 })
  expect(server.checklist_items.find((r) => r.id === 'Tent')).toMatchObject({ position: 1, version: 2 })
  expect(server.checklist_items.find((r) => r.id === 'Stove')).toMatchObject({ position: 2, version: 2 })
})

test('a create at a position in the middle inserts there and leaves earlier rows alone', () => {
  const server = new FakeSyncServer({ trip })
  server.checklist_items.push(item('Tent', 0), item('Stove', 1), item('Rope', 2))

  server.push([create('Torch', { title: 'Torch', position: 1 })])

  expect(order(server)).toEqual(['Tent', 'Torch', 'Stove', 'Rope'])
  expect(server.checklist_items.find((r) => r.id === 'Tent')).toMatchObject({ position: 0, version: 1 })
})

test('a create past the live count is clamped to the end', () => {
  const server = new FakeSyncServer({ trip })
  server.checklist_items.push(item('Tent', 0), item('Stove', 1))

  server.push([create('Torch', { title: 'Torch', position: 99 })])

  expect(order(server)).toEqual(['Tent', 'Stove', 'Torch'])
  expect(server.checklist_items.find((r) => r.id === 'Torch')).toMatchObject({ position: 2 })
})

test('a create without a position appends', () => {
  const server = new FakeSyncServer({ trip })
  server.checklist_items.push(item('Tent', 0), item('Stove', 1))

  server.push([create('Torch', { title: 'Torch' })])

  expect(order(server)).toEqual(['Tent', 'Stove', 'Torch'])
})

test('a private create at position 0 shifts only the caller private items', () => {
  const server = new FakeSyncServer({ trip })
  server.checklist_items.push(
    item('Tent', 0),
    item('Passport', 0, { private_user_id: 'u1', private: true, assignee_user_id: 'u1' }),
  )

  server.push([create('Pills', { title: 'Pills', private: true, position: 0 })])

  expect(order(server, true)).toEqual(['Pills', 'Passport'])
  expect(server.checklist_items.find((r) => r.id === 'Tent')).toMatchObject({ position: 0, version: 1 })
  expect(server.checklist_items.find((r) => r.id === 'Pills')).toMatchObject({ position: 0, private_user_id: 'u1' })
})

// Lodging rules, mirroring backend/src/rumbo/sync/tables.py and trips/lodgings_service.py.

function ch(table: Change['table'], id: string, data: Record<string, unknown>, deleted = false): Change {
  return { table, id, base_version: null, deleted, data: { trip_id: TRIP_ID, ...data } }
}

function lodgingServer(bookingType = 'accommodation') {
  const server = new FakeSyncServer({ trip })
  server.addPlace('p1', 'Hotel', -9, 38)
  server.addBooking('b1', TRIP_ID, { type: bookingType })
  server.addDay('d1', TRIP_ID, 0)
  server.addDay('d2', TRIP_ID, 1)
  return server
}

test('rejects a lodging whose booking is created in the same push', () => {
  const server = lodgingServer()
  const { results } = server.push([
    ch('bookings', 'b2', { type: 'accommodation' }),
    ch('lodgings', 'l1', { place_id: 'p1', booking_id: 'b2' }),
  ])

  expect(results.map((r) => r.status)).toEqual(['applied', 'rejected'])
  expect(results[1]).toMatchObject({ code: 'invalid' })
  expect(server.lodgings).toHaveLength(0)
})

test('accepts a lodging of an existing accommodation booking, rejects other types and trips', () => {
  const server = lodgingServer('flight')
  expect(server.push([ch('lodgings', 'l1', { place_id: 'p1', booking_id: 'b1' })]).results[0].status).toBe('rejected')
  const ok = lodgingServer()
  expect(ok.push([ch('lodgings', 'l1', { place_id: 'p1', booking_id: 'b1' })]).results[0].status).toBe('applied')
  ok.addBooking('b3', 'other-trip', { type: 'campsite' })
  expect(ok.push([ch('lodgings', 'l2', { place_id: 'p1', booking_id: 'b3' })]).results[0].status).toBe('rejected')
})

test('rejects a lodging update to an unknown booking and keeps the row', () => {
  const server = lodgingServer()
  server.addLodging('l1', TRIP_ID, 'p1')
  const { results } = server.push([ch('lodgings', 'l1', { booking_id: 'nope' })])
  expect(results[0].status).toBe('rejected')
  expect(server.lodgings[0]).toMatchObject({ booking_id: null, version: 1 })
})

test('applies lodgings before days of the same push', () => {
  const server = lodgingServer()
  const { results } = server.push([
    ch('days', 'd1', { lodging_id: 'l1' }),
    ch('lodgings', 'l1', { place_id: 'p1' }),
  ])
  expect(results.map((r) => r.status)).toEqual(['applied', 'applied'])
  expect(server.days[0]).toMatchObject({ lodging_id: 'l1' })
})

test('soft-deletes a lodging that loses its last live day', () => {
  const server = lodgingServer()
  server.addLodging('l1', TRIP_ID, 'p1')
  server.days[0].lodging_id = 'l1'
  server.days[1].lodging_id = 'l1'

  server.push([ch('days', 'd1', { lodging_id: null })])
  expect(server.lodgings[0].deleted_at).toBeNull()
  server.push([ch('days', 'd2', {}, true)])
  expect(server.lodgings[0].deleted_at).not.toBeNull()
})

test('stores null for a day pointing at a deleted lodging and rejects an unknown one', () => {
  const server = lodgingServer()
  server.addLodging('l1', TRIP_ID, 'p1', { deleted_at: NOW })
  expect(server.push([ch('days', 'd1', { lodging_id: 'l1' })]).results[0].status).toBe('applied')
  expect(server.days[0].lodging_id).toBeNull()
  expect(server.push([ch('days', 'd2', { lodging_id: 'missing' })]).results[0].status).toBe('rejected')
  expect(server.days[1].lodging_id).toBeNull()
})

test('clears booking_id on lodgings of a deleted booking', () => {
  const server = lodgingServer()
  server.addLodging('l1', TRIP_ID, 'p1', { booking_id: 'b1' })
  server.push([ch('bookings', 'b1', {}, true)])
  expect(server.lodgings[0].booking_id).toBeNull()
})

test('a wishlist delete closes the position gap of the remaining items', () => {
  const server = new FakeSyncServer({ trip })
  const w = (id: string, position: number) => ({ ...item(id, position), place_id: 'p1', added_by_user_id: 'u1' })
  server.wishlist_items.push(w('A', 0), w('B', 1), w('C', 2), w('D', 3))
  server.push([{ table: 'wishlist_items', id: 'B', base_version: null, deleted: true, data: {} }])
  const live = server.wishlist_items.filter((r) => !r.deleted_at).sort((a, b) => (a.position as number) - (b.position as number))
  expect(live.map((r) => [r.id, r.position])).toEqual([['A', 0], ['C', 1], ['D', 2]])
  expect(server.wishlist_items.find((r) => r.id === 'A')?.version).toBe(1)
  expect(server.wishlist_items.find((r) => r.id === 'C')?.version).toBe(2)
})
