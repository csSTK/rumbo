import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { blockTiles, boxSettled, LOAD, MAP_SPEC_TIMEOUT } from './fixtures/phone'
import { FakeSyncServer } from './fixtures/syncServer'

// The offline banner and the "Sync is paused" strip sit in the layout above the trip page; the page and the fixed day sheet
// inside it must make room for them instead of letting the sheet's bottom edge slide off the screen (rumbo-vsk.158).
const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: null, end_date: null, travel_style: 'road_trip', vehicle_profile: 'car',
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null, cover_image_url: null,
}

type Api = Parameters<Parameters<typeof test>[2]>[0]['api']

async function openDay(page: Page, api: Api) {
  await page.setViewportSize({ width: 375, height: 667 })
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
  server.addStop('s1', 'd1', 0, 'p-s1')
  server.legs = []
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }] })
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', '/api/sync', { respond: () => server.pull() })
  api.mock('POST', '/api/sync', { respond: () => ({ results: [] }) })

  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click({ timeout: LOAD })
  await boxSettled(sheet)
  return sheet
}

/** The sheet ends at the bottom of the screen (not above or below it), its last control is reachable and the page stays put. */
async function expectSheetOnScreen(page: Page, sheet: ReturnType<Page['getByRole']>) {
  const viewport = page.viewportSize()!
  const box = await boxSettled(sheet)
  const tabBar = page.locator('.tab-bar')
  const bar = (await tabBar.boundingBox())!
  const bottom = box.y + box.height
  expect(bottom, 'the sheet ends above the tab bar').toBeLessThanOrEqual(bar.y + 1)
  expect(bottom, 'the sheet reaches down to the tab bar').toBeGreaterThanOrEqual(bar.y - 24)
  expect(bar.y + bar.height, 'the tab bar is on screen').toBeLessThanOrEqual(viewport.height + 1)
  const last = sheet.locator('button:visible, a:visible, input:visible').last()
  await last.scrollIntoViewIfNeeded()
  const lastBox = (await last.boundingBox())!
  expect(lastBox.y + lastBox.height, 'its last control is on screen above the tab bar').toBeLessThanOrEqual(bar.y + 1)
  const scroll = await page.evaluate(() => ({
    scrollable: document.documentElement.scrollHeight - document.documentElement.clientHeight,
    y: window.scrollY,
  }))
  expect(scroll.scrollable, 'the page does not scroll').toBeLessThanOrEqual(1)
  expect(scroll.y).toBe(0)
}

test('the day sheet stays on screen and the page does not scroll while the offline banner shows', async ({ page, api }) => {
  test.setTimeout(MAP_SPEC_TIMEOUT)
  const sheet = await openDay(page, api)
  await page.context().setOffline(true)
  await expect(page.locator('.offline-banner')).toBeVisible()
  await expectSheetOnScreen(page, sheet)
})

test('the day sheet stays on screen and the page does not scroll while the sync-paused strip shows', async ({ page, api }) => {
  test.setTimeout(MAP_SPEC_TIMEOUT)
  const sheet = await openDay(page, api)
  api.mock('GET', '/api/sync', { status: 403, body: { code: 'forbidden', message: 'Forbidden' } })
  // Going online again starts a sync, which the server now refuses with 403.
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(page.locator('.offline-banner-retry')).toBeVisible({ timeout: LOAD })
  await expectSheetOnScreen(page, sheet)
})
