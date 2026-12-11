import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { mockMembersPage } from './fixtures/members'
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

function backend(api: Parameters<typeof serveSync>[0]) {
  api.signedIn()
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p1', 'Lisbon', -9.14, 38.72)
  server.addStop('s1', 'd1', 0, 'p1')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [] })
  // The owner's members page loads pending invitations; by default there are none.
  api.mock('GET', `/api/trips/${TRIP_ID}/invites`, { body: [] })
  mockMembersPage(api, TRIP_ID)
  api.mock('GET', '/api/auth/me', {
    body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' },
  })
  api.mock('GET', `/api/trips/${TRIP_ID}/days/d1/photos`, { body: [] })
}

test.use({ viewport: { width: 1280, height: 800 } })

test('the rail navigates between sections while the same map canvas stays', async ({ page, api }) => {
  backend(api)
  await blockTiles(page)
  await page.goto(`/trips/${TRIP_ID}?overview=true`)

  const rail = page.getByRole('navigation', { name: 'Trip sections' })
  await expect(rail).toBeVisible()
  await expect(page.getByRole('region', { name: 'Day plan' })).toBeVisible()
  await expect(rail.getByRole('link', { name: 'Plan' })).toHaveAttribute('aria-current', 'page')

  // Tag the map element: it must survive every section change (not be re-created).
  const map = page.locator('.trip-map')
  await expect(map).toBeVisible()
  await map.evaluate((el) => el.setAttribute('data-test-instance', 'first'))

  await rail.getByRole('link', { name: 'Budget' }).click()
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}/budget$`))
  await expect(page.getByRole('heading', { name: 'Budget' })).toBeVisible()
  await expect(rail.getByRole('link', { name: 'Budget' })).toHaveAttribute('aria-current', 'page')
  await expect(rail.getByRole('link', { name: 'Plan' })).not.toHaveAttribute('aria-current', 'page')
  await expect(page.locator('.trip-map[data-test-instance="first"]')).toBeVisible()

  await rail.getByRole('link', { name: 'Bookings' }).click()
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}/bookings$`))
  await expect(rail.getByRole('link', { name: 'Bookings' })).toHaveAttribute('aria-current', 'page')
  await expect(page.locator('.trip-shell__panel')).toBeVisible()
  await expect(page.locator('.trip-map[data-test-instance="first"]')).toBeVisible()

  await rail.getByRole('link', { name: 'Plan' }).click()
  await expect(page.getByRole('region', { name: 'Day plan' })).toBeVisible()
  await expect(rail.getByRole('link', { name: 'Plan' })).toHaveAttribute('aria-current', 'page')
  await expect(page.locator('.trip-map[data-test-instance="first"]')).toBeVisible()
})

test('Story is full width beside the rail, without the map and the panel', async ({ page, api }) => {
  backend(api)
  await blockTiles(page)
  await page.goto(`/trips/${TRIP_ID}?overview=true`)
  const rail = page.getByRole('navigation', { name: 'Trip sections' })
  await rail.getByRole('link', { name: 'Story' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Portugal' })).toBeVisible()
  await expect(rail).toBeVisible()
  await expect(rail.getByRole('link', { name: 'Story' })).toHaveAttribute('aria-current', 'page')
  await expect(page.locator('.trip-shell__panel')).toHaveCount(0)
  await expect(page.locator('.trip-map')).toHaveCount(0)
  // The page starts right of the rail.
  const railRight = await rail.evaluate((el) => el.getBoundingClientRect().right)
  const storyLeft = await page.locator('.story').evaluate((el) => el.getBoundingClientRect().left)
  expect(storyLeft).toBeGreaterThanOrEqual(railRight)
})

test('the header overflow menu offers Members, Share, Export and the offline map; Escape returns focus', async ({ page, api }) => {
  backend(api)
  await blockTiles(page)
  await page.goto(`/trips/${TRIP_ID}?overview=true`)
  await expect(page.locator('.trip-page__nav')).toHaveCount(0)
  const trigger = page.getByRole('button', { name: 'More' })
  await trigger.click()
  const menu = page.getByRole('menu', { name: 'Trip actions' })
  await expect(menu.getByRole('menuitem', { name: 'Quick setup' })).toBeFocused()
  await expect(menu.getByRole('menuitem', { name: 'Members' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: 'Share' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: 'GPX (whole trip)' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Make available offline' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(trigger).toBeFocused()

  await trigger.click()
  await menu.getByRole('menuitem', { name: 'Members' }).click()
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}/members$`))
  // The owner's members page loads the pending invitations; the page must be up before the test ends.
  await expect(page.getByRole('heading', { level: 1, name: 'Members' })).toBeVisible()
})
