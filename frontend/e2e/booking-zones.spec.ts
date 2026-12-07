import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

// The browser sits in Tokyo (UTC+9) while the booked place is in Lisbon (UTC+0 in November), so a time
// typed or shown in the device zone would read 19:00 / 01:00 instead of 10:00.
test.use({ timezoneId: 'Asia/Tokyo' })

const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: '2026-11-10', end_date: '2026-11-12', travel_style: 'road_trip',
  vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 } })
      : route.fulfill({ status: 200, body: '' }),
  )
}

test('a booking typed for a Lisbon stop reads the same local time in the list and in Today', async ({ page, api }) => {
  test.setTimeout(90_000)
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addDay('d2', TRIP_ID, 1)
  server.addPlace('p1', 'Lisbon', -9.14, 38.72)
  server.addStop('s1', 'd1', 0, 'p1')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, {
    body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }],
  })
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('POST', `/api/trips/${TRIP_ID}/legs/recompute`, { body: [] })
  api.mock('GET', '/api/auth/me', {
    body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' },
  })
  api.mock('GET', '/api/documents', { body: [] })
  api.mock('GET', '/api/ai-settings', { body: { active_provider: null, providers: [] } })
  await page.clock.setFixedTime('2026-11-10T08:00:00Z') // inside the trip, so the trip opens on Today

  await page.goto(`/trips/${TRIP_ID}/bookings/new`)
  await page.getByLabel('Type').selectOption('activity')
  await page.getByLabel('Provider').fill('Fado dinner')
  await page.getByLabel('Linked stop').selectOption('s1')
  await expect(page.getByText(/Europe\/Lisbon/)).toBeVisible()
  await page.getByLabel('Starts').fill('2026-11-10T10:00')
  await page.getByRole('button', { name: 'Save booking' }).click()

  // stored as the Lisbon wall-clock instant, not the Tokyo one
  await expect.poll(() => server.bookings.find((b) => b.provider === 'Fado dinner')?.starts_at).toMatch(/^2026-11-10T10:00:00/)
  expect(server.bookings.find((b) => b.provider === 'Fado dinner')?.timezone).toBe('Europe/Lisbon')

  const listRow = page.getByRole('region', { name: /^Day 1/ }).getByRole('listitem').filter({ hasText: 'Fado dinner' })
  await expect(listRow).toContainText('10:00')

  await page.goto(`/trips/${TRIP_ID}/today`)
  const todays = page.getByRole('list', { name: "Today's bookings" }).getByRole('listitem')
  await expect(todays).toHaveCount(1)
  await expect(todays.first()).toContainText('Fado dinner')
  await expect(todays.first()).toContainText('10:00')
})
