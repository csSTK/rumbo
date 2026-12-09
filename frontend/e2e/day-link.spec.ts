import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'
import { blockTiles, withoutWebGL } from './fixtures/tiles'

// Phone layout: Today has its back link there, and the trip page opens the day in the sheet.
test.use({ timezoneId: 'Europe/Lisbon', viewport: { width: 390, height: 844 } })

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: '2027-07-12', end_date: '2027-07-14', travel_style: 'road_trip',
  vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}
const me = { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' }

function backend(api: Parameters<typeof serveSync>[0]) {
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addDay('d2', TRIP_ID, 1)
  server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-s2', 'Sintra', -9.38, 38.8)
  server.addStop('s1', 'd1', 0, 'p-s1', { planned_arrival: '09:00:00' })
  server.addStop('s2', 'd2', 0, 'p-s2', { planned_arrival: '09:30:00' })
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('POST', `/api/trips/${TRIP_ID}/legs/recompute`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/days/d2/schedule`, { status: 404, body: { code: 'not_found', message: 'x' } })
  api.mock('GET', '/api/auth/me', { body: me })
  return server
}

test('Today links back to the trip with that day open', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  await withoutWebGL(page)
  await page.clock.setFixedTime('2027-07-13T08:00:00Z') // Lisbon 09:00, day 2
  await page.goto(`/trips/${TRIP_ID}/today`)
  await expect(page.getByRole('heading', { name: /Day 2/ })).toBeVisible({ timeout: 60_000 })
  await expect(page.getByRole('list', { name: "Today's stops" })).toBeVisible()
  await page.getByRole('link', { name: 'Trip overview', exact: true }).click()
  await expect(page).toHaveURL(/day=d2/)
  await expect(page.getByText('Sintra').first()).toBeVisible()
  await expect(page.getByText('Lisbon')).toHaveCount(0)
})

test('a notification url with ?day= opens that day', async ({ page, api, context }) => {
  api.signedIn()
  backend(api)
  api.mock('GET', '/api/notifications', {
    body: {
      items: [{ id: 'n1', kind: 'poll_started', trip_id: TRIP_ID, payload: { trip: 'Portugal', url: `/trips/${TRIP_ID}?day=d2` }, read_at: null, created_at: '2026-11-12T08:00:00Z' }],
      unread_count: 1,
      has_more: false,
    },
  })
  api.mock('POST', '/api/notifications/n1/read', { body: { id: 'n1' } })
  await context.addCookies([{ name: 'rumbo_csrf', value: 'csrf-123', url: 'http://localhost' }])
  await blockTiles(page)
  await withoutWebGL(page)
  await page.clock.setFixedTime('2027-06-01T08:00:00Z') // before the trip: the page stays on the plan
  await page.goto('/')
  await page.getByRole('button', { name: 'Notifications, 1 unread' }).click()
  await page.getByRole('dialog', { name: 'Notifications' }).getByRole('button', { name: /New poll/ }).click()
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}\\?day=d2`))
  await expect(page.getByText('Sintra').first()).toBeVisible()
  await expect(page.getByText('Lisbon')).toHaveCount(0)
})
