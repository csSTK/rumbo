import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const none = { provider: null, hint: null, status: null, providers_available: ['google', 'caldav'] }
const connected = { provider: 'caldav', hint: 'ada@icloud.com', status: 'active', providers_available: ['google', 'caldav'] }

test('calendar sync: connect CalDAV with a faked provider and see the hint', async ({ page, api, context }) => {
  api.signedIn()
  api.mock('GET', '/api/me/calendar-account', { body: none })
  api.mock('POST', '/api/me/calendar-account/caldav', { status: 201, body: connected })
  await context.addCookies([{ name: 'rumbo_csrf', value: 'csrf-123', url: 'http://localhost' }])
  await page.goto('/settings/calendar')
  await expect(page.getByRole('heading', { level: 1, name: 'Calendar sync' })).toBeVisible()
  await page.getByLabel('Server URL').fill('https://caldav.icloud.com')
  await page.getByLabel('Username').fill('ada@icloud.com')
  await page.getByLabel('App password').fill('app-secret')
  const post = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/calendar-account/caldav'))
  await page.getByRole('button', { name: 'Connect CalDAV' }).click()
  const request = await post
  expect(request.postDataJSON()).toEqual({ url: 'https://caldav.icloud.com', username: 'ada@icloud.com', password: 'app-secret' })
  expect(request.headers()['x-csrf-token']).toBe('csrf-123')
  await expect(page.getByText('ada@icloud.com')).toBeVisible()
  await expect(page.getByText('app-secret')).toHaveCount(0)
})

test('calendar sync: the OAuth return shows the connected state and clears the URL', async ({ page, api }) => {
  api.signedIn()
  api.mock('GET', '/api/me/calendar-account', { body: { ...connected, provider: 'google', hint: 'ada@gmail.com' } })
  await page.goto('/settings/calendar?result=connected')
  await expect(page.getByText('Your calendar is connected.')).toBeVisible()
  await expect(page.getByText('ada@gmail.com')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Disconnect' })).toBeVisible()
  await expect(page).toHaveURL(/\/settings\/calendar$/)
})

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: null, end_date: null, travel_style: 'road_trip', vehicle_profile: 'car',
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null,
  cover_image_url: null, version: 1, created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z', role: 'owner',
}

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 } })
      : route.fulfill({ status: 200, body: '' }),
  )
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
}

test('calendar sync: turn on sync for a trip from the trip menu', async ({ page, api, context }) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  serveSync(api, server)
  await context.addCookies([{ name: 'rumbo_csrf', value: 'csrf-123', url: 'http://localhost' }])
  api.mock('GET', '/api/me/calendar-account', { body: connected })
  api.mock('GET', '/api/me/calendar-account/calendars', {
    body: [
      { id: 'cal-home', name: 'Home', primary: true, writable: true, timezone: null },
      { id: 'cal-trips', name: 'Trips', primary: false, writable: true, timezone: null },
    ],
  })
  let link: Record<string, unknown> = { enabled: false, calendar_id: null, calendar_name: null, status: null, last_pushed_at: null, last_pulled_at: null }
  api.mock('GET', `/api/trips/${TRIP_ID}/calendar-link`, { respond: () => link })
  api.mock('PUT', `/api/trips/${TRIP_ID}/calendar-link`, {
    respond: () => (link = { enabled: true, calendar_id: 'cal-trips', calendar_name: 'Trips', status: 'active', last_pushed_at: null, last_pulled_at: null }),
  })
  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('menuitem', { name: 'Sync to calendar' }).click()
  const dialog = page.getByRole('dialog', { name: 'Sync to calendar' })
  await dialog.getByLabel('Calendar').selectOption('cal-trips')
  const put = page.waitForRequest((r) => r.method() === 'PUT' && r.url().endsWith('/calendar-link'))
  await dialog.getByRole('switch', { name: 'Sync this trip' }).click()
  expect((await put).postDataJSON()).toEqual({ calendar_id: 'cal-trips' })
  await expect(dialog.getByRole('switch', { name: 'Sync this trip' })).toBeChecked()
  await expect(dialog.getByLabel('Calendar')).toBeDisabled()
})

test('calendar sync: the day view shows an undone-change note and a stop removed in the calendar', async ({ page, api, context }) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-s1', 'Livraria Lello', -8.61, 41.14)
  server.addStop('s1', 'd1', 0, 'p-s1')
  serveSync(api, server)
  await context.addCookies([{ name: 'rumbo_csrf', value: 'csrf-123', url: 'http://localhost' }])
  api.mock('GET', `/api/trips/${TRIP_ID}/calendar-link`, {
    body: { enabled: true, calendar_id: 'cal-trips', calendar_name: 'Trips', status: 'active', last_pushed_at: null, last_pulled_at: null },
  })
  const items = [
    { id: 'i1', subject_kind: 'stop', state: 'pending_removal', note_code: null, note_at: null, day_id: null, stop_id: 's1', booking_id: null },
    { id: 'i2', subject_kind: 'lodging_in', state: 'synced', note_code: 'readonly_reverted', note_at: '2027-05-01T10:30:00Z', day_id: 'd1', stop_id: null, booking_id: null },
  ]
  api.mock('GET', `/api/trips/${TRIP_ID}/calendar-link/items`, { body: items })
  api.mock('POST', `/api/trips/${TRIP_ID}/calendar-link/items/i1/keep`, { status: 204 })
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await expect(sheet.getByText('Removed in your calendar: Livraria Lello')).toBeVisible()
  await expect(sheet.getByText('Changes to this lodging in your calendar were undone. Edit it in Rumbo.')).toBeVisible()
  const keep = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/items/i1/keep'))
  await sheet.getByRole('button', { name: 'Keep' }).click()
  await keep
  await expect(sheet.getByText(/Removed in your calendar/)).toHaveCount(0)
})
