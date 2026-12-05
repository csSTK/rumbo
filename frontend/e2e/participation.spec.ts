import type { Page } from '@playwright/test'
import { type ApiMock, expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: null, end_date: null, travel_style: 'road_trip',
  vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW,
}

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 } })
      : route.fulfill({ status: 200, body: '' }),
  )
}

function backend(api: ApiMock, role: 'owner' | 'viewer') {
  const server = new FakeSyncServer({ trip: { ...trip, role }, role })
  server.addDay('d1', TRIP_ID, 0)
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', '/api/auth/me', { body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' } })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, {
    body: [
      { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role },
      { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' },
    ],
  })
  return server
}

test('an owner marks a member as not joining a day and it syncs', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api, 'owner')
  await blockTiles(page)
  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Day 1', exact: true }).click()
  await page.getByRole('button', { name: 'More for this day' }).click()

  const bo = page.getByRole('button', { name: 'Bo' })
  await expect(bo).toHaveAttribute('aria-pressed', 'true')
  await bo.click()
  await expect(bo).toHaveAttribute('aria-pressed', 'false')
  await expect.poll(() => server.day_absences.map((a) => [a.day_id, a.user_id])).toEqual([['d1', 'u2']])

  await bo.click()
  await expect(bo).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => server.day_absences.filter((a) => !a.deleted_at)).toEqual([])
})

test('a viewer sees who joins but has no controls', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api, 'viewer')
  server.day_absences.push({ id: 'a1', version: 1, trip_id: TRIP_ID, day_id: 'd1', user_id: 'u2', created_at: NOW, updated_at: NOW, deleted_at: null })
  await blockTiles(page)
  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Day 1', exact: true }).click()
  await page.getByRole('button', { name: 'More for this day' }).click()
  await expect(page.getByRole('listitem', { name: 'Bo, not joining' })).toBeVisible()
  await expect(page.getByRole('listitem', { name: 'Ada, joining' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Bo' })).toHaveCount(0)
})

test('after a reload without connection to the members list the row still shows and can be toggled', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api, 'owner')
  await blockTiles(page)
  await page.goto(`/trips/${TRIP_ID}`)
  // No day is opened before going offline: the trip load alone stores the list.
  await expect(page.getByRole('button', { name: 'Day 1', exact: true })).toBeVisible()
  // The list is written to the local store right after it loads; reloading before that loses it.
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          new Promise<boolean>((resolve) => {
            const open = indexedDB.open('rumbo')
            open.onerror = () => resolve(false)
            open.onsuccess = () => {
              const db = open.result
              if (!db.objectStoreNames.contains('meta')) return resolve(false)
              const get = db.transaction('meta').objectStore('meta').get('members:11111111-1111-4111-8111-111111111111')
              get.onsuccess = () => {
                db.close()
                resolve(get.result !== undefined)
              }
              get.onerror = () => resolve(false)
            }
          }),
      ),
    )
    .toBe(true)

  // A fresh load with the members list unreachable (as offline): the stored list is used.
  await page.route('**/api/trips/*/members', (route) => route.abort('internetdisconnected'))
  await page.reload()
  await page.getByRole('button', { name: 'Day 1', exact: true }).click()
  await page.getByRole('button', { name: 'More for this day' }).click()
  const bo = page.getByRole('button', { name: 'Bo' })
  await expect(bo).toHaveAttribute('aria-pressed', 'true')
  await bo.click()
  await expect(bo).toHaveAttribute('aria-pressed', 'false')
  await expect.poll(() => server.day_absences.map((a) => a.user_id)).toEqual(['u2'])
})
