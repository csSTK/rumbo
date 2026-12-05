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
  api.mock('GET', `/api/trips/${TRIP_ID}/days/d1/photos`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/days/d1/track`, { status: 404, body: { code: 'not_found', message: 'none' } })
  return server
}

test('writes private notes on the trip and a day, which sync to the server', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api, 'owner')
  await blockTiles(page)

  await page.goto(`/trips/${TRIP_ID}`)
  await expect(page.getByText('Only you can see this')).toBeVisible()
  await page.getByRole('textbox', { name: 'My private note' }).fill('Plan a surprise dinner')
  await expect(page.getByText('Saved on this device')).toBeVisible()
  await expect.poll(() => server.private_notes.map((n) => [n.day_id, n.text])).toEqual([[null, 'Plan a surprise dinner']])

  await page.getByRole('button', { name: 'Day 1', exact: true }).click()
  await page.getByRole('button', { name: 'More for this day' }).click()
  await page.getByRole('textbox', { name: 'My private note' }).fill('Leave early')
  await expect(page.getByText('Saved on this device')).toBeVisible()
  await expect.poll(() => server.private_notes.map((n) => n.day_id)).toEqual([null, 'd1'])
})

test('lets a viewer write a private note', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api, 'viewer')
  await blockTiles(page)

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('textbox', { name: 'My private note' }).fill('Just for me')
  await expect.poll(() => server.private_notes.map((n) => n.text)).toEqual(['Just for me'])
})
