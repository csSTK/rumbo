import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { blockTiles, LOAD, MAP_SPEC_TIMEOUT, mapGestures, settled, type Point } from './fixtures/phone'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const baseTrip = {
  id: TRIP_ID,
  title: 'Lisbon weekend',
  start_date: null,
  end_date: null,
  travel_style: 'city_trip',
  vehicle_profile: null as string | null,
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

type Style = 'city_trip' | 'road_trip' | 'backpacking'

async function setup(page: Page, api: Parameters<Parameters<typeof test>[2]>[0]['api'], style: Style = 'city_trip') {
  const trip = { ...baseTrip, travel_style: style, vehicle_profile: style === 'road_trip' ? 'car' : null }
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
  await expect(page.locator('.trip-page__header')).toBeVisible({ timeout: LOAD })
  await expect(page.getByRole('region', { name: 'Day plan' })).toBeVisible({ timeout: LOAD })
  const header = await page.locator('.trip-page__header').boundingBox()
  const sheet = await page.getByRole('region', { name: 'Day plan' }).boundingBox()
  if (!header || !sheet) throw new Error('header or sheet missing')
  return { x: 195, y: (header.y + header.height + sheet.y) / 2 }
}

async function gestures(page: Page) {
  const marker = page.getByRole('img', { name: 'Alfama' })
  await expect(marker).toBeVisible({ timeout: LOAD })
  await page.getByRole('navigation', { name: 'Trip' }).getByRole('button', { name: 'Map' }).click()
  await settled(marker)
  const area = await freeMapPoint(page)
  await expect(page.locator('.maplibregl-canvas')).toBeVisible({ timeout: LOAD })
  await mapGestures(page, marker, page.getByRole('img', { name: 'Belem' }), area)
}

for (const style of ['city_trip', 'road_trip', 'backpacking'] as const) {
  test.describe(`map gestures on a phone (${style})`, () => {
    test.describe.configure({ timeout: MAP_SPEC_TIMEOUT })
    test('overview: drag and pinch', async ({ page, api }) => {
      await setup(page, api, style)
      await gestures(page)
    })

    test('day view: drag and pinch', async ({ page, api }) => {
      await setup(page, api, style)
      const dayButton = page.getByRole('region', { name: 'Day plan' }).getByRole('button', { name: 'Day 1', exact: true })
      await expect(dayButton).toBeVisible({ timeout: LOAD })
      await dayButton.click()
      // Only the opened day renders its timeline: the gestures below run on the day view, not the overview.
      await expect(page.getByRole('list', { name: 'Timeline of Day 1' })).toBeVisible({ timeout: LOAD })
      await gestures(page)
    })
  })
}
