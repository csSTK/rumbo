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
