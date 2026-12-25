import { expect, test } from './fixtures/api'
import { pinClock } from './fixtures/clock'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: '2026-12-22', end_date: '2026-12-24', travel_style: 'road_trip',
  vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW,
}

test.use({ viewport: { width: 1280, height: 800 } })

// In the desktop side panel (25rem) two datetime fields side by side are ~150 px wide and Chromium cuts the time.
for (const locale of ['en', 'de'] as const) {
  test(`booking form in the desktop panel shows date and time of Starts and Ends in full (${locale})`, async ({ page, api }) => {
    await pinClock(page, NOW)
    api.signedIn()
    if (locale === 'de') {
      api.mock('GET', '/api/auth/me', {
        body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'de', theme: 'system' },
      })
    }
    const server = new FakeSyncServer({ trip, role: 'owner' })
    server.addDay('d1', TRIP_ID, 0)
    serveSync(api, server)
    api.mock('GET', `/api/trips/${TRIP_ID}/members`, {
      body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }],
    })

    await page.goto(`/trips/${TRIP_ID}/bookings/new`)
    const panel = page.locator('.trip-shell__panel')
    const starts = panel.locator('input[type="datetime-local"]').nth(0)
    const ends = panel.locator('input[type="datetime-local"]').nth(1)
    await starts.fill('2026-12-22T15:30')
    await ends.fill('2026-12-24T11:00')
    await page.evaluate(() => document.fonts.ready)

    for (const field of [starts, ends]) {
      const { scrollWidth, clientWidth } = await field.evaluate((el) => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }))
      expect(scrollWidth).toBeLessThanOrEqual(clientWidth)
    }
    const a = (await starts.boundingBox())!
    const b = (await ends.boundingBox())!
    expect(b.y).toBeGreaterThanOrEqual(a.y + a.height)
    expect(await panel.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(false)
  })
}
