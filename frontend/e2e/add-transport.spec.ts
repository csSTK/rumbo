import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID, title: 'Beijing', start_date: '2027-06-01', end_date: '2027-06-03', travel_style: 'city_trip',
  vehicle_profile: null, max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner', origin_place_id: 'p-ham',
}

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 } })
      : route.fulfill({ status: 200, body: '' }),
  )
}

test('add a flight from the day view: departure and arrival in each place zone become UTC', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addPlace('p-ham', 'Hamburg', 10, 53.5)
  server.addPlace('p-pek', 'Beijing', 116.4, 39.9)
  for (const p of server.places) p.timezone = p.id === 'p-ham' ? 'Europe/Berlin' : 'Asia/Shanghai'
  server.addStay('st1', TRIP_ID, 0, 'p-pek', 2)
  server.addDay('d1', TRIP_ID, 0, null)
  server.addDay('d2', TRIP_ID, 1, 'st1')
  server.addDay('d3', TRIP_ID, 2, 'st1')
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  serveSync(api, server)

  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Add transport from Hamburg to Beijing' }).click()
  const dialog = page.getByRole('dialog', { name: 'Add transport' })
  await expect(dialog.getByRole('group', { name: 'From' })).toContainText('Hamburg')
  await expect(dialog.getByRole('group', { name: 'To' })).toContainText('Beijing')
  await dialog.getByLabel('Flight number').fill('LH 720')
  await expect(dialog.getByLabel('Departure date')).toHaveValue('2027-06-01')
  await expect(dialog.getByText('The arrival must be after the departure')).toBeHidden()
  await dialog.getByLabel('Departure time').fill('18:40')
  await dialog.getByLabel('Arrival date').fill('2027-06-02')
  await dialog.getByLabel('Arrival time').fill('10:55')
  await dialog.getByRole('button', { name: 'Add transport' }).click()
  await expect(dialog).toBeHidden()
  await expect.poll(() => server.bookings.map((b) => [b.type, b.starts_at, b.ends_at])).toEqual([
    ['flight', '2027-06-01T16:40:00.000Z', '2027-06-02T02:55:00.000Z'],
  ])
})
