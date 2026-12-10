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

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: TILEJSON })
      : route.fulfill({ status: 200, body: '' }),
  )
}

test('the trip opens and can be edited offline; the edit is sent when back online', async ({
  page,
  context,
  api,
}) => {
  // A fresh context loads the app and the lazy map chunk from the dev server before going offline: about
  // 10 s with 2 workers and 22 s with 4 on a loaded 4-core box, which left no headroom under the 30 s default.
  test.setTimeout(60_000)
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-s2', 'Sintra', -9.38, 38.8)
  server.addStop('s1', 'd1', 0, 'p-s1')
  server.addStop('s2', 'd1', 1, 'p-s2')
  server.legs = [] // routes not computed yet: drive time unknown, and "Retry" needs the server
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  // Playwright answers routed requests even when the context is offline; a real network would fail them.
  let offline = false
  await page.route('**/api/**', (route) =>
    offline ? route.abort('internetdisconnected') : route.fallback(),
  )

  // Online: the trip list loads and the first sync stores the trip on this device.
  await page.goto('/')
  const card = page.getByRole('link', { name: /Portugal/ })
  await expect(card).toBeVisible()
  await expect(page.getByText("You're offline")).toHaveCount(0)

  // Visit the trip once so the (lazy) map code is loaded; the production build precaches it.
  await card.click()
  await expect(page.getByRole('region', { name: 'Day plan' })).toBeVisible()
  await expect(page.getByRole('img', { name: 'Lisbon' })).toBeVisible() // the lazy map chunk has loaded
  await page.locator('.trip-rail').getByRole('link', { name: 'All trips' }).click()
  await expect(card).toBeVisible()

  offline = true
  await context.setOffline(true)
  await expect(page.getByText("You're offline")).toBeVisible()

  // Offline: open the trip from the local store and edit a stop.
  await card.click()
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await expect(sheet.getByRole('list', { name: 'Timeline of Day 1' }).locator('.stop-row')).toHaveCount(2)
  await sheet.getByRole('button', { name: 'Details for Sintra' }).click()
  await sheet.getByRole('button', { name: 'Edit' }).click()
  await sheet.getByLabel('Notes').fill('Pena Palace')
  await sheet.getByRole('button', { name: 'Save' }).click()
  await expect(sheet.getByText('Pena Palace')).toBeVisible()
  await sheet.getByRole('button', { name: 'Back to day' }).click()

  // Online-only actions are off and say why.
  await expect(sheet.getByRole('searchbox', { name: 'Search places' })).toBeDisabled()
  await expect(sheet.getByText('Place search needs a connection.').first()).toBeVisible()
  await expect(sheet.getByRole('button', { name: 'Retry' })).toBeDisabled()

  // Nothing reached the server while offline.
  expect(server.pushes).toHaveLength(0)

  offline = false
  await context.setOffline(false)
  await expect(page.getByText("You're offline")).toHaveCount(0)
  await expect.poll(() => server.pushes.flat().map((c) => [c.table, c.id, c.data.notes])).toContainEqual([
    'stops',
    's2',
    'Pena Palace',
  ])
  expect(server.stops.find((s) => s.id === 's2')?.notes).toBe('Pena Palace')
})
