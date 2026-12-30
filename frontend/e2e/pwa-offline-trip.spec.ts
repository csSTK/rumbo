import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'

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

const TILEJSON = {
  tilejson: '3.0.0',
  tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'],
  minzoom: 0,
  maxzoom: 14,
}

// Map tiles are not precached (they come from a third-party host): the test answers them with
// empty tiles. The app shell and the lazy map chunk come from the service worker's precache.
async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: TILEJSON })
      : route.fulfill({ status: 200, body: '' }),
  )
}

test('cold start offline: the trip opens from Dexie, is edited, and the edit syncs when back online', async ({
  page,
  context,
  api,
}) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-s2', 'Sintra', -9.38, 38.8)
  server.addStop('s1', 'd1', 0, 'p-s1')
  server.addStop('s2', 'd1', 1, 'p-s2')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  // Playwright answers routed requests even when the context is offline; a real network would
  // fail them. Registered last, so it wins: while "offline" nothing can come from the mocks.
  let offline = false
  await page.route('**/api/**', (route) =>
    offline ? route.abort('internetdisconnected') : route.fallback(),
  )

  // Online: the service worker installs and the first sync stores the trip on this device.
  await page.goto('/')
  await expect(page.getByRole('link', { name: /Portugal/ })).toBeVisible()
  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.reload() // puts the page under the worker
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
  await expect(page.getByRole('link', { name: /Portugal/ })).toBeVisible()

  // Offline cold start: a full navigation straight to the trip URL.
  offline = true
  await context.setOffline(true)
  await page.goto(`/trips/${TRIP_ID}`)
  await expect(page.getByText("You're offline")).toBeVisible()
  await expect(page.getByRole('heading', { level: 1, name: 'Portugal' })).toBeVisible()
  const sheet = page.getByRole('region', { name: 'Day plan' })
  // The itinerary list renders from Dexie with the network cut: route hint and the day rows.
  await expect(sheet.getByRole('button', { name: 'Day 1', exact: true })).toHaveAttribute('aria-expanded', 'false')
  await expect(sheet.getByRole('button', { name: 'Add cities and nights' })).toBeVisible()
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await expect(sheet.getByRole('list', { name: 'Timeline of Day 1' }).locator('.stop-row')).toHaveCount(2)
  await expect(page.getByRole('img', { name: 'Sintra' })).toBeVisible()

  await sheet.getByRole('button', { name: 'Details for Sintra' }).click()
  await sheet.getByRole('button', { name: 'Edit' }).click()
  await sheet.getByLabel('Notes').fill('Pena Palace')
  await sheet.getByRole('button', { name: 'Save' }).click()
  await expect(sheet.getByText('Pena Palace')).toBeVisible()

  // Nothing reached the server while offline (the trip came from Dexie, not from a pull).
  expect(server.pushes).toHaveLength(0)

  // Back online: the session is looked up again, the engine starts and pushes the edit.
  offline = false
  await context.setOffline(false)
  await expect(page.getByText("You're offline")).toHaveCount(0)
  await expect
    .poll(() => server.pushes.flat().map((c) => [c.table, c.id, c.data.notes]))
    .toContainEqual(['stops', 's2', 'Pena Palace'])

  // The synced edit is still what the itinerary shows after a reload.
  await page.reload()
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await sheet.getByRole('button', { name: 'Details for Sintra' }).click()
  await expect(sheet.getByText('Pena Palace')).toBeVisible()
})
