import type { BrowserContext } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

// Runs against the production build served by `vite preview` (project "pwa"), which sends the
// same security headers as the web image (frontend/nginx/security-headers.conf), so the built
// app, its service worker and the MapLibre worker run under the real Content-Security-Policy.

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const HOST = 'https://tiles.openfreemap.org'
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

// A valid vector tile with a few empty layers.
const LAYER = Buffer.from([0x1a, 0x09, 0x0a, 0x05, 0x77, 0x61, 0x74, 0x65, 0x72, 0x78, 0x02])
const TILE = Buffer.concat(Array.from({ length: 4 }, () => LAYER))

async function fakeTileHost(context: BrowserContext) {
  const requests: string[] = []
  await context.route(`${HOST}/**`, (route) => {
    const url = route.request().url()
    requests.push(url)
    if (url === `${HOST}/planet`) {
      return route.fulfill({
        json: { tilejson: '3.0.0', tiles: [`${HOST}/planet/test/{z}/{x}/{y}.pbf`], minzoom: 0, maxzoom: 14 },
        headers: { 'access-control-allow-origin': '*' },
      })
    }
    return route.fulfill({ status: 200, body: TILE, contentType: 'application/x-protobuf', headers: { 'access-control-allow-origin': '*' } })
  })
  return requests
}

test('the build, its service worker and the map run under the Content-Security-Policy', async ({ page, context, api }) => {
  api.signedIn()
  const tileRequests = await fakeTileHost(context)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
  server.addStop('s1', 'd1', 0, 'p-s1')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })

  const violations: string[] = []
  page.on('console', (msg) => {
    if (/content security policy/i.test(msg.text())) violations.push(msg.text())
  })
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      console.error(`Content Security Policy violation: ${e.violatedDirective} ${e.blockedURI}`)
    })
  })

  const response = await page.goto('/')
  const headers = response?.headers() ?? {}
  expect(headers['content-security-policy']).toContain("frame-ancestors 'none'")
  expect(headers['content-security-policy']).toContain("object-src 'none'")
  expect(headers['x-frame-options']).toBe('DENY')

  await expect(page.getByRole('link', { name: /Portugal/ })).toBeVisible()
  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.reload()
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)

  // The map: its worker starts from a blob/own URL and the tiles come from the allowed host.
  await page.getByRole('link', { name: /Portugal/ }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Portugal' })).toBeVisible()
  await expect.poll(() => tileRequests.some((u) => u.startsWith(`${HOST}/planet/test/`)), { timeout: 15_000 }).toBe(true)
  await expect(page.locator('canvas.maplibregl-canvas')).toBeVisible()

  expect(violations).toEqual([])
})
