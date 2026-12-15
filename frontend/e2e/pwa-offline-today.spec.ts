import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: '2027-07-12', end_date: '2027-07-14', travel_style: 'road_trip',
  vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: 10000,
  daily_budget_currency: 'EUR', cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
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

test('Today works offline after a reload: stops, next leg, booking and spend come from the device', async ({
  page,
  context,
  api,
}) => {
  api.signedIn()
  await blockTiles(page)
  await page.clock.setFixedTime('2027-07-13T08:00:00Z') // Lisbon 09:00, day 2
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addDay('d2', TRIP_ID, 1)
  server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-s2', 'Sintra', -9.38, 38.8)
  server.addPlace('p-s3', 'Cascais', -9.42, 38.7)
  server.addStop('s1', 'd1', 0, 'p-s1', { planned_arrival: '09:00:00' })
  server.addStop('s2', 'd2', 0, 'p-s2', { planned_arrival: '09:30:00' })
  server.addStop('s3', 'd2', 1, 'p-s3', { planned_arrival: '12:30:00' })
  server.addBooking('b1', TRIP_ID, { type: 'accommodation', provider: 'Hotel Sol', starts_at: '2027-07-13T14:00:00Z', ends_at: '2027-07-15T10:00:00Z' })
  server.expenses.push({
    id: 'x1', version: 1, trip_id: TRIP_ID, day_id: null, booking_id: null, paid_by_user_id: 'u1', category: 'food',
    amount_minor: 4200, currency: 'EUR', amount_trip_minor: 4200, fx_rate: '1', spent_on: '2027-07-13', note: 'Lunch',
    split_method: 'none', shares: [], created_at: NOW, updated_at: NOW, deleted_at: null,
  })
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('POST', `/api/trips/${TRIP_ID}/legs/recompute`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/days/d2/schedule`, { status: 404, body: { code: 'not_found', message: 'x' } })
  api.mock('GET', '/api/auth/me', { body: { id: 'u1', email: 'ada@example.com', display_name: '', home_currency: 'EUR', locale: 'en', theme: 'system' } })
  // While "offline" nothing can come from the mocks (Playwright answers routed requests even offline).
  let offline = false
  await page.route('**/api/**', (route) => (offline ? route.abort('internetdisconnected') : route.fallback()))

  // Online: install the worker, open Today and let the first sync store the trip on the device.
  await page.goto(`/trips/${TRIP_ID}/today`)
  await expect(page.getByRole('list', { name: "Today's stops" }).getByRole('listitem')).toHaveCount(2)
  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.reload()
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
  await expect(page.getByRole('region', { name: "Today's spending" })).toContainText('€42.00 of €100.00')

  // Offline: reload Today; everything comes from Dexie.
  offline = true
  await context.setOffline(true)
  await page.reload()
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}/today$`))
  await expect(page.getByRole('heading', { name: /Day 2/ })).toBeVisible()
  const stops = page.getByRole('list', { name: "Today's stops" }).getByRole('listitem')
  await expect(stops).toHaveCount(2)
  await expect(stops.nth(0)).toContainText('Sintra')
  await expect(stops.nth(1)).toContainText('Cascais')
  await expect(page.getByRole('region', { name: 'Next leg' })).toContainText('Sintra')
  const bookings = page.getByRole('list', { name: "Today's bookings" }).getByRole('listitem')
  await expect(bookings).toHaveCount(1)
  await expect(bookings.first()).toContainText('Hotel Sol')
  await expect(page.getByRole('region', { name: "Today's spending" })).toContainText('€42.00 of €100.00')
})
