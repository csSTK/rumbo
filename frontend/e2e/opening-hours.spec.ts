import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'
import { withoutWebGL } from './fixtures/tiles'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID, title: 'Hours', start_date: '2027-03-01', end_date: '2027-03-03', travel_style: 'city_trip',
  vehicle_profile: null, max_drive_minutes_per_day: null, ev_range_km: null,
  daily_budget_minor: null, daily_budget_currency: null, cover_image_url: null,
  version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

// Mirrors check_closes_during_visit in backend/src/rumbo/planner/feasibility.py (params day, name, time, closes).
// English shows the server's message; other languages word the text from the params (see the German test).
const closesDuringVisit = {
  severity: 'warning', day_id: 'd1', stop_id: 's1', code: 'closes_during_visit',
  message: 'Museum may close at 17:00, before the visit ends on Mon 01 Mar, according to OpenStreetMap.',
  params: { day: 1, name: 'Museum', time: '16:30', closes: '17:00' },
}

// The fixtures assume Lisbon wall-clock time (stops are times of day in the place's zone).
test.use({ timezoneId: 'Europe/Lisbon' })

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
  server.addStop('s1', 'd1', 0, 'p1', { planned_arrival: '16:30:00', planned_departure: '18:00:00' })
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
  // Arriving after opening: no opens-later hint.
  await expect(page.getByRole('note').filter({ hasText: 'Opens at' })).toHaveCount(0)
})

test('the silent fill turns Hours unknown into real hours after the sync pull', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p1', 'Museum', -8.61, 41.15)
  server.places[0].opening_hours = 'Mo-Su 10:00-17:00'
  server.addPlace('p2', 'Bakery', -8.62, 41.16)
  server.addStop('s1', 'd1', 0, 'p1')
  server.addStop('s2', 'd1', 1, 'p2')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  let fills = 0
  api.mock('POST', `/api/trips/${TRIP_ID}/days/d1/opening-hours-fill`, {
    respond: () => {
      fills += 1
      const bakery = server.places.find((p) => p.id === 'p2')!
      bakery.opening_hours = 'Mo-Su 07:00-13:00'
      bakery.version = (bakery.version as number) + 1
      bakery.updated_at = '2026-11-09T11:00:00Z'
      return { filled: 1 }
    },
  })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Day 1', exact: true }).click()
  await expect(page.getByRole('button', { name: /^Opening hours of Bakery: Open 07:00–13:00$/ })).toBeVisible()
  await expect(page.getByText('Hours unknown')).toHaveCount(0)
  expect(fills).toBe(1)
})

test('the opens-later hint names the first timed stop that arrives before its place opens', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p1', 'Museum', -8.61, 41.15)
  server.places[0].opening_hours = 'Mo-Su 10:00-17:00'
  server.addStop('s1', 'd1', 0, 'p1', { planned_arrival: '08:30:00' })
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Day 1', exact: true }).click()
  const hint = page.getByRole('note').filter({ hasText: 'Opens at 10:00' })
  await expect(hint).toBeVisible()
  await expect(hint).toContainText('Museum')
})

test('Today shows the hours row of each stop and opens the week', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  await withoutWebGL(page)
  await page.clock.setFixedTime('2027-03-01T12:00:00Z')
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p1', 'Museum', -8.61, 41.15)
  server.places[0].opening_hours = 'Mo-Su 10:00-17:00'
  server.addPlace('p2', 'Park', -8.62, 41.16)
  server.addStop('s1', 'd1', 0, 'p1', { planned_arrival: '13:00:00' })
  server.addStop('s2', 'd1', 1, 'p2', { planned_arrival: '15:00:00' })
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })

  await page.goto(`/trips/${TRIP_ID}`)
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}/today$`))
  const stops = page.getByRole('list', { name: 'Stops' })
  const toggle = stops.getByRole('button', { name: /^Opening hours of Museum: Open 10:00–17:00$/ })
  await expect(toggle).toBeVisible()
  await expect(stops.getByText('Hours unknown')).toHaveCount(1)
  await toggle.click()
  await expect(page.getByRole('list', { name: 'Opening hours this week' }).getByRole('listitem')).toHaveCount(7)
})

test('the closing warning is worded from the server params in German', async ({ page, api }) => {
  api.signedIn()
  api.mock('GET', '/api/auth/me', { body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'de', theme: 'system' } })
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p1', 'Museum', -8.61, 41.15)
  server.places[0].opening_hours = 'Mo-Su 10:00-17:00'
  server.addStop('s1', 'd1', 0, 'p1', { planned_arrival: '16:30:00', planned_departure: '18:00:00' })
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [closesDuringVisit] })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Tag 1', exact: true }).click()
  await expect(page.getByRole('button', { name: /Museum schließt laut OpenStreetMap eventuell um 17:00, bevor dein Besuch endet \(Ankunft 16:30\)\.$/ })).toBeVisible()
})
