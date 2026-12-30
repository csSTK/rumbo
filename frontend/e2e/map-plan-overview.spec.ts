import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: '2027-07-12', end_date: '2027-07-13', travel_style: 'city_trip', vehicle_profile: null,
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null, cover_image_url: null,
  origin_place_id: 'p-home', version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

function backend(api: Parameters<typeof serveSync>[0]) {
  api.signedIn()
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addPlace('p-home', 'Hamburg', 10, 53.5)
  server.addPlace('p-lis', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-belem', 'Belem', -9.2, 38.69)
  server.addPlace('p-alfama', 'Alfama', -9.13, 38.71)
  server.addStay('A', TRIP_ID, 0, 'p-lis', 2)
  server.addDay('d1', TRIP_ID, 0, 'A')
  server.addDay('d2', TRIP_ID, 1, 'A')
  server.addStop('s1', 'd1', 0, 'p-belem')
  server.addStop('s2', 'd2', 0, 'p-alfama')
  // The outbound flight leaves the origin on day 1; a city trip has no origin legs, so only the flight puts the home pin there.
  server.addBooking('flight-out', TRIP_ID, {
    type: 'flight', provider: 'TAP', starts_at: '2027-07-12T08:00:00Z', ends_at: '2027-07-12T11:00:00Z',
    start_place_id: 'p-home', end_place_id: 'p-lis', details: { flight_number: 'TP 1' },
  })
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [] })
  api.mock('POST', `/api/trips/${TRIP_ID}/legs/recompute`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/days/d1/photos`, { body: [] })
}

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 } })
      : route.fulfill({ status: 200, body: '' }),
  )
}

test.use({ viewport: { width: 1280, height: 800 } })
test.setTimeout(90_000)

test('the home pin shows on the day the flight leaves the origin and not on the next day', async ({ page, api }) => {
  backend(api)
  await blockTiles(page)
  await page.goto(`/trips/${TRIP_ID}?overview=true`)
  await expect(page.locator('section[data-stay-id="A"]')).toHaveAttribute('data-open', 'true', { timeout: 60_000 }) // a trip with one stay starts unfolded
  const stay = page.locator('section[data-stay-id="A"]')
  await stay.getByRole('button', { name: 'Day 1', exact: true }).click()
  await expect(page.locator('.trip-map__marker[data-marker-id="s1"]')).toBeVisible()
  await expect(page.locator('.trip-map__marker[data-home]')).toHaveCount(1)
  await stay.getByRole('button', { name: 'Day 2', exact: true }).click()
  await expect(page.locator('.trip-map__marker[data-marker-id="s2"]')).toBeVisible()
  await expect(page.locator('.trip-map__marker[data-home]')).toHaveCount(0)
})

test('Plan shows its own markers and leaving Plan shows the overview', async ({ page, api }) => {
  backend(api)
  await blockTiles(page)
  await page.goto(`/trips/${TRIP_ID}?overview=true`)
  await expect(page.locator('section[data-stay-id="A"]')).toHaveAttribute('data-open', 'true', { timeout: 60_000 }) // a trip with one stay starts unfolded
  const rail = page.getByRole('navigation', { name: 'Trip sections' })
  await page.locator('section[data-stay-id="A"]').getByRole('button', { name: 'Day 2', exact: true }).click()
  const s1 = page.locator('.trip-map__marker[data-marker-id="s1"]')
  const s2 = page.locator('.trip-map__marker[data-marker-id="s2"]')
  await expect(s2).toBeVisible()
  await expect(s1).toHaveCount(0) // Plan shows the open day only, not the whole-trip overview
  await expect(page.locator('.trip-map__marker[data-home]')).toHaveCount(0)

  await rail.getByRole('link', { name: 'Budget' }).click()
  await expect(page.getByRole('heading', { name: 'Budget' })).toBeVisible()
  await expect(s1).toBeVisible() // the overview shows every day
  await expect(page.locator('.trip-map__marker[data-home]')).toHaveCount(1) // and the home pin
  await expect(s2).toBeVisible()

  await rail.getByRole('link', { name: 'Plan' }).click()
  await expect(page.getByRole('region', { name: 'Day plan' })).toBeVisible()
  await expect(page.locator('.trip-map__marker[data-marker-id="stay-A"]')).toBeVisible()
})
