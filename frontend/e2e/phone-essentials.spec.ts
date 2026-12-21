import { expect, test } from './fixtures/api'
import { blockTiles } from './fixtures/phone'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID, title: 'Iberia', start_date: '2026-12-01', end_date: '2026-12-04', travel_style: 'backpacking',
  vehicle_profile: null, max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

test('phone: Essentials opens from the overflow menu and Back to trip returns to the trip', async ({ page, api }) => {
  await page.clock.setFixedTime(NOW) // before the trip, so the Plan view is not replaced by Today
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addPlace('p-lisbon', 'Lisbon', -9.14, 38.72)
  server.addStay('A', TRIP_ID, 0, 'p-lisbon', 2)
  server.addDay('d1', TRIP_ID, 0, 'A')
  server.addDay('d2', TRIP_ID, 1, 'A')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, {
    body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }],
  })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'More', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Essentials' }).click()
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}/essentials$`))
  await expect(page.getByRole('heading', { level: 1, name: 'Essentials' })).toBeVisible()
  await expect(page.getByRole('article').getByRole('heading', { name: 'Portugal' })).toBeVisible()
  await expect(page.getByRole('navigation', { name: 'Trip' })).toBeVisible()

  await page.getByRole('link', { name: 'Back to trip' }).click()
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}(\\?|$)`))
  await expect(page.getByRole('heading', { level: 1, name: 'Essentials' })).toHaveCount(0)
})
