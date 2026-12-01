import type { Locator, Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID,
  title: 'Lisbon weekend',
  start_date: null,
  end_date: null,
  travel_style: 'city_trip',
  vehicle_profile: null,
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
  version: 1,
  created_at: NOW,
  updated_at: NOW,
  role: 'owner',
}

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({
          json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 },
        })
      : route.fulfill({ status: 200, body: '' }),
  )
}

async function center(marker: Locator) {
  const box = await marker.boundingBox()
  if (!box) throw new Error('marker not visible')
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}

type Point = { x: number; y: number }

/** Real touch input through CDP: each finger is a list of positions, moved in lockstep. */
async function touch(page: Page, fingers: Point[][]) {
  const cdp = await page.context().newCDPSession(page)
  const at = (i: number) => fingers.map((f, id) => ({ ...f[i], id }))
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(0) })
  for (let i = 1; i < fingers[0].length; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(i) })
    await page.waitForTimeout(16)
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await cdp.detach()
}

function line(from: Point, to: Point, steps = 12): Point[] {
  return Array.from({ length: steps + 1 }, (_, i) => ({
    x: from.x + ((to.x - from.x) * i) / steps,
    y: from.y + ((to.y - from.y) * i) / steps,
  }))
}

/** Waits until the marker stops moving (the initial fit and any animation are done). */
async function settled(marker: Locator) {
  let last = await center(marker)
  let still = 0
  while (still < 5) {
    await marker.page().waitForTimeout(100)
    const now = await center(marker)
    still = Math.hypot(now.x - last.x, now.y - last.y) < 0.5 ? still + 1 : 0
    last = now
  }
}

async function setup(page: Page, api: Parameters<Parameters<typeof test>[2]>[0]['api']) {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-a', 'Alfama', -9.13, 38.71)
  server.addPlace('p-b', 'Belem', -9.2, 38.69)
  server.addStop('s1', 'd1', 0, 'p-a')
  server.addStop('s2', 'd1', 1, 'p-b')
  serveSync(api, server)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
  await page.goto(`/trips/${TRIP_ID}`)
}

/** The free band of map between the glass header and the sheet at its peek (Map tab). */
async function freeMapPoint(page: Page): Promise<Point> {
  const header = await page.locator('.trip-page__header').boundingBox()
  const sheet = await page.getByRole('region', { name: 'Day plan' }).boundingBox()
  if (!header || !sheet) throw new Error('header or sheet missing')
  return { x: 195, y: (header.y + header.height + sheet.y) / 2 }
}

async function gestures(page: Page) {
  const marker = page.getByRole('img', { name: 'Alfama' })
  await expect(marker).toBeVisible()
  await page.getByRole('navigation', { name: 'Trip' }).getByRole('button', { name: 'Map' }).click()
  await settled(marker)
  const area = await freeMapPoint(page)
  // The map must be reachable: nothing but the canvas sits at the gesture point.
  await expect(page.locator('.maplibregl-canvas')).toBeVisible()
  expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.className, area)).toContain('maplibregl-canvas')
  const start = await center(marker)

  // One-finger drag moves the map.
  await touch(page, [line(area, { x: area.x + 80, y: area.y + 20 })])
  await page.waitForTimeout(800)
  const dragged = await center(marker)
  expect(dragged.x - start.x).toBeGreaterThan(40)

  // The view is not reset to the city afterwards.
  await page.waitForTimeout(1500)
  const later = await center(marker)
  expect(Math.abs(later.x - dragged.x)).toBeLessThan(2)

  await pinch(page, marker, area)

  // Double tap zooms in.
  const other = page.getByRole('img', { name: 'Belem' })
  const spread = async () => {
    const [a, b] = [await center(marker), await center(other)]
    return Math.hypot(a.x - b.x, a.y - b.y)
  }
  const before = await spread()
  await touch(page, [[area]])
  await page.waitForTimeout(60)
  await touch(page, [[area]])
  await page.waitForTimeout(800)
  expect(await spread()).toBeGreaterThan(before * 1.3)
}

async function pinch(page: Page, marker: Locator, c: Point) {
  // Pinch out zooms in: the two markers move apart.
  const other = page.getByRole('img', { name: 'Belem' })
  const gap = async () => Math.hypot((await center(marker)).x - (await center(other)).x, (await center(marker)).y - (await center(other)).y)
  const before = await gap()
  await touch(page, [line({ x: c.x - 20, y: c.y }, { x: c.x - 90, y: c.y }), line({ x: c.x + 20, y: c.y }, { x: c.x + 90, y: c.y })])
  await page.waitForTimeout(800)
  expect(await gap()).toBeGreaterThan(before * 1.3)
}

test.describe('map gestures on a phone (city trip)', () => {
  test('overview: drag and pinch', async ({ page, api }) => {
    await setup(page, api)
    await gestures(page)
  })

  test('day view: drag and pinch', async ({ page, api }) => {
    await setup(page, api)
    await page.getByRole('region', { name: 'Day plan' }).getByRole('button', { name: 'Day 1' }).click()
    await gestures(page)
  })
})
