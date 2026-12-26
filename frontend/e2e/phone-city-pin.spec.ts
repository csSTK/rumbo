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

test('tapping a city pin on the map opens that city in the plan', async ({ page, api }) => {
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
  const porto = sheet.getByRole('button', { name: /^Porto/ })
  await expect(porto).toHaveAttribute('aria-expanded', 'false', { timeout: LOAD })
  // The folded Trip overview bar does not touch the readiness line below it.
  const bar = await page.getByRole('button', { name: /^Trip overview/ }).boundingBox()
  const readiness = await page.locator('.readiness').first().boundingBox()
  expect(readiness!.y - (bar!.y + bar!.height)).toBeGreaterThan(8)
  // The Map tab brings the sheet down to its peek: the pins are free to tap.
  const tabs = page.getByRole('navigation', { name: 'Trip' })
  await tabs.getByRole('button', { name: 'Map' }).tap()
  await expect(tabs.getByRole('button', { name: 'Map' })).toHaveAttribute('aria-current', 'page')

  await page.getByRole('button', { name: 'Porto, 1 night' }).tap()

  await expect(tabs.getByRole('button', { name: 'Plan' })).toHaveAttribute('aria-current', 'page')
  await expect(porto).toHaveAttribute('aria-expanded', 'true')
  await expect(sheet.getByRole('button', { name: 'Day 3', exact: true })).toBeInViewport()
  await expect(page.locator('.trip-map__marker[data-active]')).toHaveAttribute('aria-label', 'Porto, 1 night')
})
