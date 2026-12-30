import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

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
  version: 1,
  created_at: NOW,
  updated_at: NOW,
  role: 'owner',
}

const TILEJSON = {
  tilejson: '3.0.0',
  tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'],
  minzoom: 0,
  maxzoom: 14,
}

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet') ? route.fulfill({ json: TILEJSON }) : route.fulfill({ status: 200, body: '' }),
  )
}

// Lisbon, Porto, Sintra: Sintra is next to Lisbon, so Lisbon, Sintra, Porto is the shorter order.
// The stops are s1 (Lisbon), s2 (Porto), s3 (Sintra); `stopOrder` sets the day's current order.
function fakeBackend(api: Parameters<typeof serveSync>[0], stopOrder: string[] = ['s1', 's2', 's3']) {
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-lisbon', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-porto', 'Porto', -8.61, 41.15)
  server.addPlace('p-sintra', 'Sintra', -9.38, 38.8)
  const places: Record<string, string> = { s1: 'p-lisbon', s2: 'p-porto', s3: 'p-sintra' }
  stopOrder.forEach((id, position) => server.addStop(id, 'd1', position, places[id]))
  serveSync(api, server)
  return server
}

/**
 * A travel-matrix response for `ids` (request order). `seconds` gives the symmetric drive time per
 * unordered stop pair, keyed 'a-b'; the diagonal is 0.
 */
function travelMatrix(ids: string[], seconds: Record<string, number>) {
  const key = (a: string, b: string) => [a, b].sort().join('-')
  return {
    profile: 'car',
    point_ids: ids,
    durations_s: ids.map((a) => ids.map((b) => (a === b ? 0 : seconds[key(a, b)]))),
  }
}

test('optimise the stop order of a day from a preview and apply it', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = fakeBackend(api)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
  api.mock('POST', `/api/trips/${TRIP_ID}/days/d1/travel-matrix`, {
    status: 503,
    body: { code: 'routing_unavailable', message: 'Routing is unavailable.' },
  })
  await page.goto(`/trips/${TRIP_ID}`)

  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await sheet.getByRole('button', { name: 'More for this day' }).click()
  await sheet.getByRole('button', { name: 'Optimise order' }).click()

  const dialog = page.getByRole('dialog', { name: 'Optimise stop order' })
  await expect(dialog.getByText('Basis: straight-line distance')).toBeVisible()
  await expect(dialog.getByRole('list', { name: 'Proposed order' }).getByRole('listitem')).toHaveText([/Lisbon/, /Sintra/, /Porto/])
  await expect(dialog.getByRole('alert')).toHaveCount(0)

  await dialog.getByRole('button', { name: 'Apply' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(sheet.getByRole('button', { name: /^Details for / })).toHaveText([/Lisbon/, /Sintra/, /Porto/])
  await expect.poll(() => server.liveStops('d1').map((s) => s.id)).toEqual(['s1', 's3', 's2'])
})

test('cancel leaves the order as it is', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = fakeBackend(api)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
  api.mock('POST', `/api/trips/${TRIP_ID}/days/d1/travel-matrix`, { status: 503, body: { code: 'routing_unavailable', message: 'x' } })
  await page.goto(`/trips/${TRIP_ID}`)

  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await sheet.getByRole('button', { name: 'More for this day' }).click()
  await sheet.getByRole('button', { name: 'Optimise order' }).click()
  await page.getByRole('dialog', { name: 'Optimise stop order' }).getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(server.liveStops('d1').map((s) => s.id)).toEqual(['s1', 's2', 's3'])
})

test('online, the travel-time matrix sets the basis and the applied order', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = fakeBackend(api)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
  // Lisbon-Porto 1000 s, Lisbon-Sintra 2000 s, Porto-Sintra 5000 s: the current order (Lisbon, Porto, Sintra) costs 6000 s,
  // the best one (Porto, Lisbon, Sintra) 3000 s. The straight-line order would be Lisbon, Sintra, Porto.
  api.mock('POST', `/api/trips/${TRIP_ID}/days/d1/travel-matrix`, {
    body: travelMatrix(['s1', 's2', 's3'], { 's1-s2': 1000, 's1-s3': 2000, 's2-s3': 5000 }),
  })
  await page.goto(`/trips/${TRIP_ID}`)

  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await sheet.getByRole('button', { name: 'More for this day' }).click()
  await sheet.getByRole('button', { name: 'Optimise order' }).click()

  const dialog = page.getByRole('dialog', { name: 'Optimise stop order' })
  await expect(dialog.getByText('Basis: travel time')).toBeVisible()
  await expect(dialog.getByText('Checking travel time…')).toHaveCount(0)
  await expect(dialog.getByText('1 h 40 min', { exact: true })).toBeVisible()
  await expect(dialog.getByText('50 min', { exact: true })).toBeVisible()
  await expect(dialog.getByRole('list', { name: 'Proposed order' }).getByRole('listitem')).toHaveText([/Porto/, /Lisbon/, /Sintra/])

  await dialog.getByRole('button', { name: 'Apply' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(sheet.getByRole('button', { name: /^Details for / })).toHaveText([/Porto/, /Lisbon/, /Sintra/])
  await expect.poll(() => server.liveStops('d1').map((s) => s.id)).toEqual(['s2', 's1', 's3'])
})

test('already in the best order shows the message and no Apply button', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  // Current order Lisbon, Porto, Sintra. By straight line Lisbon, Sintra, Porto is shorter, so the straight-line
  // result would offer a change. Under the mocked drive times (Lisbon-Porto 1000 s, Porto-Sintra 1000 s,
  // Lisbon-Sintra 9000 s) the current order is the cheapest (2000 s; reversed, the same), so 'Already best.'
  // can only come from the travel-time matrix.
  const server = fakeBackend(api, ['s1', 's2', 's3'])
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
  api.mock('POST', `/api/trips/${TRIP_ID}/days/d1/travel-matrix`, {
    body: travelMatrix(['s1', 's2', 's3'], { 's1-s2': 1000, 's2-s3': 1000, 's1-s3': 9000 }),
  })
  await page.goto(`/trips/${TRIP_ID}`)

  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await sheet.getByRole('button', { name: 'More for this day' }).click()
  const matrixRequest = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith(`/days/d1/travel-matrix`))
  await sheet.getByRole('button', { name: 'Optimise order' }).click()
  await matrixRequest

  const dialog = page.getByRole('dialog', { name: 'Optimise stop order' })
  await expect(dialog.getByText('Checking travel time…')).toHaveCount(0)
  await expect(dialog.getByRole('status').filter({ hasText: 'This day is already in the best order.' })).toBeVisible()
  await expect(dialog.getByText('Basis: travel time')).toBeVisible()
  await expect(dialog.getByRole('list', { name: 'Proposed order' })).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: 'Apply' })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(server.liveStops('d1').map((s) => s.id)).toEqual(['s1', 's2', 's3'])
})

test("the preview starts at the previous night's lodging, not at the stay, and the matrix request carries it", async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  // Day 1 sleeps in a Cascais lodging (next to Lisbon) although its stay is Porto; the stops are on day 2.
  // From the lodging the shortest order is Sintra, Lisbon, Porto; from the stay (Porto) it would be Porto, Lisbon, Sintra.
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addPlace('p-lisbon', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-porto', 'Porto', -8.61, 41.15)
  server.addPlace('p-sintra', 'Sintra', -9.38, 38.8)
  server.addPlace('p-cascais', 'Hotel Cascais', -9.42, 38.7)
  server.addStay('st1', TRIP_ID, 0, 'p-porto', 1)
  server.addLodging('l1', TRIP_ID, 'p-cascais')
  server.addDay('d1', TRIP_ID, 0, 'st1', 'l1')
  server.addDay('d2', TRIP_ID, 1)
  server.addStop('s1', 'd2', 0, 'p-porto')
  server.addStop('s2', 'd2', 1, 'p-lisbon')
  server.addStop('s3', 'd2', 2, 'p-sintra')
  serveSync(api, server)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
  api.mock('POST', `/api/trips/${TRIP_ID}/days/d2/travel-matrix`, { status: 503, body: { code: 'routing_unavailable', message: 'x' } })
  await page.goto(`/trips/${TRIP_ID}`)

  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 2, no stay' }).click()
  await sheet.getByRole('button', { name: 'More for this day' }).click()
  const matrixRequest = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/days/d2/travel-matrix'))
  await sheet.getByRole('button', { name: 'Optimise order' }).click()

  const dialog = page.getByRole('dialog', { name: 'Optimise stop order' })
  await expect(dialog.getByText('Start: Hotel Cascais')).toBeVisible()
  await expect(dialog.getByRole('list', { name: 'Proposed order' }).getByRole('listitem')).toHaveText([/Sintra/, /Lisbon/, /Porto/])
  expect((await matrixRequest).postDataJSON()).toEqual({ stop_ids: ['s1', 's2', 's3'], start_place_id: 'p-cascais' })
})

test('applying a proposed order of five stops lands exactly that order on the server, without a conflict', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  // On one line: A at 0, B at 4, C at 1, D at 3, E at 2 degrees east. From A the nearest-neighbour order is A, C, E, D, B.
  const names = ['Alba', 'Bora', 'Cala', 'Dena', 'Eira']
  const east = [0, 4, 1, 3, 2]
  names.forEach((name, i) => {
    server.addPlace(`p${i + 1}`, name, east[i], 40)
    server.addStop(`s${i + 1}`, 'd1', i, `p${i + 1}`)
  })
  serveSync(api, server)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
  api.mock('POST', `/api/trips/${TRIP_ID}/days/d1/travel-matrix`, { status: 503, body: { code: 'routing_unavailable', message: 'x' } })
  await page.goto(`/trips/${TRIP_ID}`)

  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await sheet.getByRole('button', { name: 'More for this day' }).click()
  await sheet.getByRole('button', { name: 'Optimise order' }).click()
  const dialog = page.getByRole('dialog', { name: 'Optimise stop order' })
  await expect(dialog.getByRole('list', { name: 'Proposed order' }).getByRole('listitem')).toHaveText([/Alba/, /Cala/, /Eira/, /Dena/, /Bora/])
  await dialog.getByRole('button', { name: 'Apply' }).click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => server.liveStops('d1').map((s) => s.id)).toEqual(['s1', 's3', 's5', 's4', 's2'])
  await expect(sheet.getByRole('button', { name: /^Details for / })).toHaveText([/Alba/, /Cala/, /Eira/, /Dena/, /Bora/])
  await expect(page.getByText(/changed elsewhere|clashes with a newer version/i)).toHaveCount(0)
})
