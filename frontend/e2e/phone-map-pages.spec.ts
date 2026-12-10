import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { blockTiles, boxSettled, LOAD, MAP_SPEC_TIMEOUT, mapGestures, type Point } from './fixtures/phone'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'


/** A point inside the map canvas that nothing else covers (scanned, so layout changes don't matter). */
async function freeCanvasPoint(page: Page): Promise<Point> {
  await expect(page.locator('.maplibregl-canvas')).toBeVisible({ timeout: LOAD })
  const point = await page.evaluate(() => {
    const canvas = document.querySelector('.maplibregl-canvas')!.getBoundingClientRect()
    const top = Math.max(0, canvas.top)
    const bottom = Math.min(innerHeight, canvas.bottom)
    for (let y = top + 10; y < bottom; y += 6) {
      for (const x of [195, 120, 270]) {
        if (document.elementFromPoint(x, y)?.className.toString().includes('maplibregl-canvas')) return { x, y }
      }
    }
    return null
  })
  if (!point) throw new Error('no uncovered map point')
  return point
}

const TOKEN = 'tok_AbC-123'
const shared = {
  trip: { title: 'Lofoten', start_date: '2027-06-01', end_date: '2027-06-02', travel_style: 'road_trip' },
  days: [
    {
      position: 0,
      title: 'Reine',
      stops: [
        { id: 's1', position: 0, kind: 'sight', planned_arrival: '10:00:00', planned_departure: null, duration_minutes: 90, place: { name: 'Reine', longitude: 13.09, latitude: 67.93 } },
        { id: 's2', position: 1, kind: 'sight', planned_arrival: null, planned_departure: null, duration_minutes: null, place: { name: 'Hamnoy', longitude: 13.3, latitude: 67.95 } },
      ],
    },
  ],
  legs: [],
}

test.describe('map gestures on a phone (other map screens)', () => {
  test.describe.configure({ timeout: MAP_SPEC_TIMEOUT })

  test('public shared trip page: drag and pinch', async ({ page, api }) => {
    await blockTiles(page)
    api.mock('GET', '/api/auth/me', { status: 401, body: { code: 'unauthorized', message: 'Not signed in' } })
    api.mock('GET', `/api/shared/${TOKEN}`, { body: shared })
    await page.goto(`/shared/${TOKEN}`)
    const first = page.getByRole('img', { name: 'Reine' })
    await expect(first).toBeVisible({ timeout: LOAD })
    const area = await freeCanvasPoint(page)
    await mapGestures(page, first, page.getByRole('img', { name: 'Hamnoy' }), area)
  })

  test('new trip sheet map: drag and pinch', async ({ page, api }) => {
    api.signedIn()
    await blockTiles(page)
    const server = new FakeSyncServer({ trip: { id: '22222222-2222-4222-8222-222222222222', title: 'Seed' } })
    server.trips = []
    server.memberships = []
    serveSync(api, server)
    await page.route('**/api/places/search*', (route) => {
      const lisbon = new URL(route.request().url()).searchParams.get('q')?.startsWith('Lis')
      return route.fulfill({
        json: [
          lisbon
            ? { id: 'p-lis', name: 'Lisbon', longitude: -9.14, latitude: 38.72, address: 'Lisbon, Portugal', country_code: 'PT', timezone: 'Europe/Lisbon', category: 'city' }
            : { id: 'p-porto', name: 'Porto', longitude: -8.61, latitude: 41.15, address: 'Porto, Portugal', country_code: 'PT', timezone: 'Europe/Lisbon', category: 'city' },
        ],
      })
    })
    await page.goto('/')
    await page.getByRole('button', { name: 'Plan a new trip' }).click()
    const dialog = page.getByRole('dialog', { name: 'Where to?' })
    await boxSettled(page.getByRole('dialog', { name: 'Where to?' })) // sheet entrance animation
    await dialog.getByRole('radio', { name: 'City trip' }).check()
    await dialog.getByRole('searchbox', { name: 'Where to?' }).fill('Lis')
    await dialog.getByRole('button', { name: /Lisbon/ }).click()
    await dialog.getByRole('button', { name: 'Add another city' }).click()
    await dialog.getByRole('searchbox', { name: 'Add another city' }).fill('Por')
    await dialog.getByRole('button', { name: /Porto/ }).click()
    const first = page.getByRole('img', { name: 'Lisbon' })
    await expect(first).toBeVisible({ timeout: LOAD })
    const area = await freeCanvasPoint(page)
    await mapGestures(page, first, page.getByRole('img', { name: 'Porto' }), area)
  })
})
