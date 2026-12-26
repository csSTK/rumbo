import { expect, test } from './fixtures/api'
import { blockTiles, LOAD, MAP_SPEC_TIMEOUT } from './fixtures/phone'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: '2027-07-12', end_date: '2027-07-14', travel_style: 'city_trip', vehicle_profile: null,
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null, cover_image_url: null,
  version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

test('a city card unfolds and folds by touch and its day opens', async ({ page, api }) => {
  test.setTimeout(MAP_SPEC_TIMEOUT)
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addPlace('p-lis', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-por', 'Porto', -8.61, 41.15)
  server.addStay('A', TRIP_ID, 0, 'p-lis', 2)
  server.addStay('B', TRIP_ID, 1, 'p-por', 1)
  server.addDay('d1', TRIP_ID, 0, 'A')
  server.addDay('d2', TRIP_ID, 1, 'A')
  server.addDay('d3', TRIP_ID, 2, 'B')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [] })
  api.mock('POST', `/api/trips/${TRIP_ID}/legs/recompute`, { body: [] })
  await page.clock.setFixedTime('2027-06-01T08:00:00Z')

  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  const lisbon = sheet.getByRole('button', { name: /^Lisbon/ })
  await expect(lisbon).toHaveAttribute('aria-expanded', 'false', { timeout: LOAD })
  // The trip overview starts folded, so the first city is on screen without scrolling.
  await expect(lisbon).toBeInViewport()
  await expect(sheet.getByRole('button', { name: /^Trip overview/ })).toHaveAttribute('aria-expanded', 'false')
  const box = (await lisbon.boundingBox())!
  expect(box.height).toBeGreaterThanOrEqual(44)
  await lisbon.tap()
  await expect(lisbon).toHaveAttribute('aria-expanded', 'true')
  const day1 = sheet.getByRole('button', { name: 'Day 1', exact: true })
  await day1.tap()
  await expect(day1).toHaveAttribute('aria-expanded', 'true')
  await lisbon.tap()
  await expect(sheet.getByRole('button', { name: 'Day 1', exact: true })).toHaveCount(0)
  await expect(sheet.getByRole('list', { name: 'Timeline of Day 1' })).toHaveCount(0)
})
