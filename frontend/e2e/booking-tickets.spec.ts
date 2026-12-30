import { expect, test } from './fixtures/api'
import { pinClock } from './fixtures/clock'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'
import { PKPASS, PKPASS_TYPE, storeTicket } from './fixtures/tickets'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: '2026-11-10', end_date: '2026-11-12', travel_style: 'road_trip',
  vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

test.use({ timezoneId: 'Europe/Lisbon', viewport: { width: 1280, height: 800 } })

function backend(api: Parameters<typeof serveSync>[0], withTicket: boolean) {
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p1', 'Lisbon', -9.14, 38.72)
  server.addStop('s1', 'd1', 0, 'p1')
  server.addBooking('b-train', TRIP_ID, {
    type: 'train', provider: 'CP Comboios', starts_at: '2026-11-11T09:30:00Z', has_attachment: withTicket,
  })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }] })
  api.mock('GET', '/api/auth/me', { body: { id: 'u1', email: 'ada@example.com', display_name: '', home_currency: 'EUR', locale: 'en', theme: 'system' } })
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  serveSync(api, server)
  return server
}

test('uploading a .pkpass ticket shows a Download link', async ({ page, api }) => {
  await pinClock(page, NOW)
  api.signedIn()
  const server = backend(api, false)
  await page.route('**/api/trips/*/bookings/b-train/attachment', async (route) => {
    if (route.request().method() === 'POST') {
      const row = server.bookings.find((b) => b.id === 'b-train')!
      row.has_attachment = true
      row.version += 1
      return route.fulfill({ json: row })
    }
    return route.fulfill({ contentType: PKPASS_TYPE, body: PKPASS })
  })

  await page.goto(`/trips/${TRIP_ID}/bookings/b-train`)
  await expect(page.getByText('No ticket attached.')).toBeVisible({ timeout: 30_000 })
  await page.getByLabel('Ticket file').setInputFiles({ name: 'pass.pkpass', mimeType: PKPASS_TYPE, buffer: PKPASS })
  const download = page.getByRole('link', { name: 'Download' })
  await expect(download).toBeVisible({ timeout: 30_000 })
  await expect(download).toHaveAttribute('download', 'ticket.pkpass')
  await expect(download).toHaveAttribute('href', /^blob:/)
  await expect(page.getByRole('button', { name: 'Remove ticket' })).toBeVisible()
})

test('a stored ticket opens offline from Bookings and from Today without asking the server', async ({ page, context, api }) => {
  // Inside the trip dates, so the trip opens on Today.
  await pinClock(page, '2026-11-11T10:00:00Z')
  api.signedIn()
  backend(api, true)
  let offline = false
  const attachmentRequests: string[] = []
  await page.route('**/api/**', (route) => {
    const url = route.request().url()
    if (url.endsWith('/attachment')) attachmentRequests.push(url)
    return offline ? route.abort('internetdisconnected') : route.fallback()
  })

  await page.goto(`/trips/${TRIP_ID}/bookings`)
  const rail = page.locator('.trip-rail')
  const row = page.getByRole('link', { name: /CP Comboios/ })
  await expect(row).toBeVisible({ timeout: 30_000 })
  await storeTicket(page, TRIP_ID, 'b-train', 1, PKPASS_TYPE, 'PK pass')

  // Warm the lazy pages while online (the stored copy is used, so no request), then go offline.
  await row.click()
  await expect(page.getByRole('link', { name: 'Download' })).toBeVisible({ timeout: 30_000 })
  await rail.getByRole('link', { name: 'Today' }).click()
  await expect(page.getByRole('button', { name: 'Show ticket' })).toBeVisible({ timeout: 30_000 })
  await rail.getByRole('link', { name: 'Bookings' }).click()
  await expect(row).toBeVisible()

  offline = true
  await context.setOffline(true)
  await expect(page.getByText("You're offline")).toBeVisible()

  await row.click()
  await expect(page.getByRole('link', { name: 'Download' })).toHaveAttribute('href', /^blob:/, { timeout: 30_000 })
  await expect(page.getByText(/not stored on this device/)).toHaveCount(0)

  await rail.getByRole('link', { name: 'Today' }).click()
  await page.getByRole('button', { name: 'Show ticket' }).click()
  const todayDownload = page.getByRole('list', { name: "Today's bookings" }).getByRole('link', { name: 'Download' })
  await expect(todayDownload).toHaveAttribute('href', /^blob:/, { timeout: 30_000 })
  await expect(todayDownload).toHaveAttribute('download', 'ticket.pkpass')

  expect(attachmentRequests).toEqual([])
})
