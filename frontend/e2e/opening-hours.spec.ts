import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID, title: 'Hours', start_date: '2027-03-01', end_date: '2027-03-03', travel_style: 'city_trip',
  vehicle_profile: null, max_drive_minutes_per_day: null, ev_range_km: null,
  daily_budget_minor: null, daily_budget_currency: null, cover_image_url: null,
  version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

const closesDuringVisit = {
  severity: 'warning', day_id: 'd1', stop_id: 's1', code: 'closes_during_visit',
  message: 'Museum closes at 17:00, during your visit (16:30–18:00).',
  params: { name: 'Museum', closes: '17:00', arrival: '16:30', departure: '18:00' },
}

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 } })
      : route.fulfill({ status: 200, body: '' }),
  )
}

test('stop rows show opening hours, a tap opens the week, and the closing warning is visible', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p1', 'Museum', -8.61, 41.15)
  server.addPlace('p2', 'Park', -8.62, 41.16)
  server.places[0].opening_hours = 'Mo-Su 10:00-17:00'
  server.addStop('s1', 'd1', 0, 'p1', { planned_arrival: '2027-03-01T16:30:00Z', planned_departure: '2027-03-01T18:00:00Z' })
  server.addStop('s2', 'd1', 1, 'p2')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [closesDuringVisit] })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Day 1', exact: true }).click()

  const toggle = page.getByRole('button', { name: /^Opening hours of Museum: Open 10:00–17:00$/ })
  await expect(toggle).toBeVisible()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(page.getByText('Hours unknown')).toHaveCount(1)

  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  const week = page.getByRole('list', { name: 'Opening hours this week' })
  await expect(week).toBeVisible()
  await expect(week.getByRole('listitem')).toHaveCount(7)

  await expect(page.getByRole('button', { name: `Warning: ${closesDuringVisit.message}` })).toBeVisible()
})
