import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const NOW = '2026-11-09T10:00:00Z'
const TRIP_ID = '11111111-1111-4111-8111-111111111111'

const trip = {
  id: TRIP_ID,
  title: 'Portugal',
  start_date: null,
  end_date: null,
  travel_style: 'road_trip',
  vehicle_profile: 'car',
  currency: 'EUR',
  fuel_consumption_per_100: '7.00',
  fuel_price: '1.7890',
  fuel_price_currency: 'EUR',
  fuel_price_trip: '1.7890',
  fuel_price_rate_date: null,
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
}

const TILEJSON = { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 }

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet') ? route.fulfill({ json: TILEJSON }) : route.fulfill({ status: 200, body: '' }),
  )
}

test('the fuel estimate shows after a reload while offline, from the local store', async ({ page, context, api }) => {
  test.setTimeout(120_000)
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p1', 'Lisbon', -9.14, 38.72)
  server.addPlace('p2', 'Sintra', -9.38, 38.8)
  server.addStop('s1', 'd1', 0, 'p1')
  server.addStop('s2', 'd1', 1, 'p2')
  server.expenses.push({
    id: 'x-dinner', version: 1, trip_id: TRIP_ID, day_id: 'd1', booking_id: null, paid_by_user_id: 'u1',
    category: 'food', amount_minor: 4200, currency: 'EUR', amount_trip_minor: 4200, fx_rate: '1',
    spent_on: '2026-11-10', note: 'Dinner', split_method: 'none', shares: [],
    created_at: NOW, updated_at: NOW, deleted_at: null,
  })
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  let offline = false
  await page.route('**/api/**', (route) => (offline ? route.abort('internetdisconnected') : route.fallback()))

  // Online: the service worker installs and the first sync stores the trip on this device.
  await page.goto('/')
  await expect(page.getByRole('link', { name: /Portugal/ })).toBeVisible()
  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.reload()
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
  await page.goto(`/trips/${TRIP_ID}/budget`)
  // Seeing the synced expense means the pull has stored the trip and legs.
  await expect(page.getByText('Dinner')).toBeVisible({ timeout: 60_000 })
  const section = page.getByRole('region', { name: 'Fuel estimate' })
  await expect(section).toBeVisible()

  // Offline: a full reload of the budget page. 30 km at 7 l/100 km = 2.1 l at 1.789 = 3.76.
  offline = true
  await context.setOffline(true)
  await page.reload()
  await expect(page.getByText('Dinner')).toBeVisible({ timeout: 60_000 })
  await expect(page.getByText("You're offline")).toBeVisible()
  await expect(section.getByText(/3\.76/).first()).toBeVisible()
  await expect(section.getByText('30 km · 2.1 l').first()).toBeVisible()
  await expect(section.getByRole('listitem', { name: /^Day 1/ })).toBeVisible()
})
