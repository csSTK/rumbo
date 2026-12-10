import { expect, test } from './fixtures/api'
import { blockTiles } from './fixtures/phone'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID, title: 'Lisbon weekend', start_date: null, end_date: null, travel_style: 'city_trip', vehicle_profile: null,
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null,
  cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

test('phone: the wishlist opens from the overflow menu and Back to trip returns to the trip', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addPlace('p-castle', 'Castelo de Sao Jorge', -9.133, 38.713)
  server.wishlist_items.push({
    id: 'w-castle', version: 1, trip_id: TRIP_ID, place_id: 'p-castle', note: 'Go at sunset', category: 'sights',
    added_by_user_id: 'u1', position: 0, created_at: NOW, updated_at: NOW, deleted_at: null,
  })
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, {
    body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }],
  })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'More', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Wishlist' }).click()
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}/wishlist$`))
  await expect(page.getByRole('heading', { name: 'Wishlist' })).toBeVisible()
  await expect(page.locator('.wishlist__name')).toHaveText(['Castelo de Sao Jorge'])
  await expect(page.getByText('Go at sunset')).toBeVisible()
  await expect(page.getByRole('navigation', { name: 'Trip' })).toBeVisible()

  await page.getByRole('link', { name: 'Back to trip' }).click()
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}(\\?|$)`))
  await expect(page.getByRole('heading', { name: 'Wishlist' })).toHaveCount(0)
})
