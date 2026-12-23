import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'
import { blockTiles } from './fixtures/tiles'

// Built app: maplibre-gl.css is its own chunk there and loads after the app's map styles, so its
// `.maplibregl-*` rules must never win over ours. The dev server does not reproduce that order.

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: TRIP_ID, title: 'Lisbon weekend', start_date: null, end_date: null, travel_style: 'city_trip',
  vehicle_profile: null, max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

async function openTrip(page: Page, api: Parameters<Parameters<typeof test>[2]>[0]['api']) {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-a', 'Alfama', -9.13, 38.71)
  server.addStop('s1', 'd1', 0, 'p-a')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  await page.goto(`/trips/${TRIP_ID}`)
  await expect(page.getByRole('img', { name: 'Alfama' })).toBeAttached({ timeout: 30_000 })
}

/** Moves the stylesheet that holds MapLibre's own rules before or after all the others. */
async function moveMapLibreStyles(page: Page, to: 'first' | 'last') {
  const moved = await page.evaluate((to) => {
    const sheet = [...document.styleSheets].find((s) =>
      [...s.cssRules].some((r) => r instanceof CSSStyleRule && r.selectorText === '.maplibregl-map'),
    )
    const node = sheet?.ownerNode
    if (!node) return false
    if (to === 'first') document.head.prepend(node)
    else document.head.append(node)
    return true
  }, to)
  expect(moved, 'MapLibre stylesheet').toBe(true)
}

async function expectMapRulesWin(page: Page) {
  const map = page.locator('.trip-map')
  await expect(map).toHaveCSS('position', 'fixed')
  const viewport = page.viewportSize()!
  await expect.poll(() => map.boundingBox()).toEqual({ x: 0, y: 0, ...viewport })
  // Our marker fade uses the design token, not MapLibre's 0.2s.
  await expect(page.getByRole('img', { name: 'Alfama' })).toHaveCSS('transition-duration', '0.25s')
}

for (const [device, viewport] of [
  ['phone', { width: 390, height: 844 }],
  ['desktop', { width: 1280, height: 800 }],
] as const) {
  test.describe(`trip map in the built app (${device})`, () => {
    test.use({ viewport })

    test('fills the viewport in either stylesheet order', async ({ page, api }) => {
      await openTrip(page, api)
      await expectMapRulesWin(page)
      await moveMapLibreStyles(page, 'first')
      await expectMapRulesWin(page)
      await moveMapLibreStyles(page, 'last')
      await expectMapRulesWin(page)
    })
  })
}

test.describe('trip header in the built app (phone)', () => {
  test.use({ viewport: { width: 390, height: 844 } })

  test('sits at the top and can be tapped', async ({ page, api }) => {
    await openTrip(page, api)
    const header = page.locator('.trip-page__header')
    await expect.poll(async () => (await header.boundingBox())?.y).toBeLessThan(60)
    // A trial click fails when another element (the tab bar) covers the control.
    await header.getByRole('link', { name: 'All trips' }).click({ trial: true, timeout: 5_000 })
    await header.getByRole('button', { name: 'More' }).click({ trial: true, timeout: 5_000 })
  })
})
