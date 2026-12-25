import { expect, test } from './fixtures/api'
import { blockTiles, LOAD, MAP_SPEC_TIMEOUT } from './fixtures/phone'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID, title: 'Lisbon weekend', start_date: null, end_date: null, travel_style: 'city_trip', vehicle_profile: null,
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null,
  cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

test.describe('Start a vote on a phone', () => {
  test.setTimeout(MAP_SPEC_TIMEOUT)

  test('brings the new-vote heading into the visible sheet and focuses it', async ({ page, api }) => {
    api.signedIn()
    await blockTiles(page)
    const server = new FakeSyncServer({ trip, role: 'owner' })
    server.addDay('d1', TRIP_ID, 0)
    for (let i = 0; i < 6; i++) {
      server.addPlace(`p${i}`, `Place ${i}`, -9.13 + i * 0.01, 38.71)
      server.addStop(`s${i}`, 'd1', i, `p${i}`)
    }
    serveSync(api, server)
    api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
    api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [] })
    api.mock('GET', `/api/trips/${TRIP_ID}/polls`, { body: [] })
    api.mock('GET', '/api/auth/me', {
      body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' },
    })
    await page.goto(`/trips/${TRIP_ID}`, { timeout: LOAD })
    const sheet = page.getByRole('region', { name: 'Day plan' })
    await sheet.getByRole('button', { name: 'Day 1', exact: true }).click({ timeout: LOAD })
    await sheet.getByRole('button', { name: 'More for this day' }).click()
    await sheet.getByRole('button', { name: 'Start a vote' }).tap()

    const heading = sheet.getByRole('heading', { name: 'New vote' })
    await expect(heading).toBeFocused()
    await expect
      .poll(async () => {
        const body = await sheet.locator('.glass-sheet__body').boundingBox()
        const h = await heading.boundingBox()
        return !!body && !!h && h.y >= body.y - 1 && h.y + h.height <= body.y + body.height + 1
      })
      .toBe(true)
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('New vote')
    const inside = async (loc: typeof heading) => {
      const body = await sheet.locator('.glass-sheet__body').boundingBox()
      const b = await loc.boundingBox()
      return !!body && !!b && b.y >= body.y - 1 && b.y + b.height <= body.y + body.height + 1
    }
    await expect.poll(() => inside(sheet.getByRole('textbox', { name: 'Question' }))).toBe(true)
  })
})
