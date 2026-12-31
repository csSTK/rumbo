import type { Page } from '@playwright/test'
import { type ApiMock, expect, test } from './fixtures/api'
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
  role: 'owner',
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

/** Fake sync server plus the online-only endpoints (warnings, place search). */
function fakeBackend(api: ApiMock) {
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-s2', 'Sintra', -9.38, 38.8)
  server.addPlace('p-porto', 'Porto', -8.61, 41.15)
  server.addStop('s1', 'd1', 0, 'p-s1')
  server.addStop('s2', 'd1', 1, 'p-s2')
  serveSync(api, server)
  return server
}

async function onlineEndpoints(page: Page, server: FakeSyncServer) {
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) =>
    route.fulfill({
      json:
        server.liveStops('d1').length > 2
          ? [
              {
                severity: 'warning',
                day_id: 'd1',
                stop_id: null,
                code: 'day_overfull',
                message: 'Day 1 has more than fits in a day.',
              },
            ]
          : [],
    }),
  )
  await page.route('**/api/places/search*', (route) =>
    route.fulfill({
      json: [
        {
          id: 'p-porto',
          name: 'Porto',
          longitude: -8.61,
          latitude: 41.15,
          address: 'Porto, Portugal',
          country_code: 'PT',
          timezone: 'Europe/Lisbon',
          category: 'city',
        },
      ],
    }),
  )
}

test('plan a day: add, reorder and remove stops; the map follows', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  await onlineEndpoints(page, fakeBackend(api))
  await page.goto(`/trips/${TRIP_ID}`)

  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  const rows = sheet.getByRole('list', { name: 'Timeline of Day 1' }).locator('.stop-row')
  await expect(rows).toHaveCount(2)

  // add via place search
  await sheet.getByRole('searchbox', { name: 'Search places' }).fill('Por')
  await sheet.getByRole('button', { name: 'Add Porto', exact: true }).click()
  await expect(rows).toHaveCount(3)
  await expect(page.getByRole('img', { name: 'Porto' })).toBeVisible()

  // reorder with the keyboard
  await sheet.getByRole('button', { name: 'Reorder Porto' }).focus()
  await page.keyboard.press('ArrowUp')
  await expect(rows.nth(1)).toContainText('Porto')

  // detail
  await sheet.getByRole('button', { name: 'Details for Porto' }).click()
  await expect(sheet.getByRole('heading', { name: 'Porto' })).toBeVisible()
  await sheet.getByRole('button', { name: 'Back to day' }).click()

  // remove
  await sheet.getByRole('button', { name: 'Remove Lisbon' }).click()
  await expect(rows).toHaveCount(2)
  await expect(page.getByRole('img', { name: 'Lisbon' })).toHaveCount(0)
})

test.describe('phone size', () => {
  test.use({ viewport: { width: 390, height: 844 } })

  test('the sheet snaps between peek, half and full', async ({ page, api }) => {
    api.signedIn()
    await blockTiles(page)
    await onlineEndpoints(page, fakeBackend(api))
    await page.goto(`/trips/${TRIP_ID}`)
    const sheet = page.getByRole('region', { name: 'Day plan' })
    await expect(sheet).toHaveAttribute('data-snap', 'half')
    await sheet.getByRole('button', { name: 'Resize sheet' }).press('ArrowUp')
    await expect(sheet).toHaveAttribute('data-snap', 'full')
    await sheet.getByRole('button', { name: 'Resize sheet' }).press('ArrowDown')
    await sheet.getByRole('button', { name: 'Resize sheet' }).press('ArrowDown')
    await expect(sheet).toHaveAttribute('data-snap', 'peek')
  })
})

test('at desktop width the trip header and day sheet form a left side panel', async ({ page, api }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  api.signedIn()
  await blockTiles(page)
  await onlineEndpoints(page, fakeBackend(api))
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await expect(sheet).toBeVisible()
  await expect(sheet.getByRole('button', { name: 'Resize sheet' })).toHaveCount(0)
  const vw = 1280
  const header = page.locator('.trip-page__header')
  const canvas = page.locator('.maplibregl-canvas').first()
  // The panel and the map settle after the first paint (the canvas keeps its
  // default size until MapLibre resizes it), so poll the geometry.
  await expect
    .poll(async () => {
      const [box, head, map] = await Promise.all([
        sheet.boundingBox(),
        header.boundingBox(),
        canvas.boundingBox(),
      ])
      if (!box || !head || !map) return false
      return (
        box.x < vw / 2 &&
        box.x + box.width <= 520 &&
        box.width > 300 &&
        head.x < vw / 2 &&
        head.y + head.height <= box.y + 1 &&
        map.width > vw - 50
      )
    })
    .toBe(true)
})

test('stats follow the day and warnings update after an edit', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  await onlineEndpoints(page, fakeBackend(api))
  await page.goto(`/trips/${TRIP_ID}`)

  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  const stats = sheet.getByRole('group', { name: 'Day stats' })
  await expect(stats).toContainText('30 min')
  await expect(stats).toContainText('30 km')
  await expect(sheet.getByRole('button', { name: /more than fits/ })).toHaveCount(0)

  await sheet.getByRole('searchbox', { name: 'Search places' }).fill('Por')
  await sheet.getByRole('button', { name: 'Add Porto', exact: true }).click()
  const warning = sheet.getByRole('button', { name: /more than fits/ })
  await expect(warning).toBeVisible()
  await expect(stats).toContainText('1 h')

  await warning.click()
  await expect(sheet.getByRole('region', { name: 'Warning details' })).toContainText('Suggested fix')

  await sheet.getByRole('button', { name: 'Remove Porto' }).click()
  await expect(warning).toHaveCount(0)
})

test('day view says routing is unavailable and Retry asks the server again', async ({ page, api }) => {
  api.signedIn()
  const server = fakeBackend(api)
  server.legs = [] // unrouted pairs: the plan view asks the server to route them
  let recomputes = 0
  api.mock('POST', `/api/trips/${TRIP_ID}/legs/recompute`, {
    respond: () => {
      recomputes += 1
      return { code: 'routing_unavailable', message: 'Routing is unavailable.' }
    },
    status: 502,
  })
  await blockTiles(page)
  await onlineEndpoints(page, server)
  await page.goto(`/trips/${TRIP_ID}`)

  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  const stats = sheet.getByRole('group', { name: 'Day stats' })
  await expect(stats).toContainText('Routing unavailable')
  await expect.poll(() => recomputes).toBeGreaterThan(0)
  const before = recomputes
  await stats.getByRole('button', { name: 'Retry' }).click()
  await expect.poll(() => recomputes).toBeGreaterThan(before)
})

test('removing a stop offers Undo that restores it with its notes and position', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = fakeBackend(api)
  server.stops.find((s) => s.id === 's1')!.notes = 'Book the tram'
  await onlineEndpoints(page, server)
  await page.goto(`/trips/${TRIP_ID}`)

  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  const rows = sheet.getByRole('list', { name: 'Timeline of Day 1' }).locator('.stop-row')
  await expect(rows).toHaveCount(2)

  await sheet.getByRole('button', { name: 'Remove Lisbon' }).click()
  await expect(rows).toHaveCount(1)
  await expect(page.getByRole('status').filter({ hasText: 'Removed Lisbon' })).toBeVisible()

  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(rows).toHaveCount(2)
  await expect(rows.nth(0)).toContainText('Lisbon')
  await expect(rows.nth(1)).toContainText('Sintra')
  await expect(page.getByRole('img', { name: 'Lisbon' })).toBeVisible()

  // The restored stop kept its notes and reached the server as a new live stop at position 0.
  await sheet.getByRole('button', { name: 'Details for Lisbon' }).click()
  await expect(sheet.getByText('Book the tram')).toBeVisible()
  await expect
    .poll(() => server.liveStops('d1').map((s) => [s.place_id, s.notes, s.position]))
    .toEqual([['p-s1', 'Book the tram', 0], ['p-s2', null, 1]])
})
