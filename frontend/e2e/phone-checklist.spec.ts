import { expect, test } from './fixtures/api'
import { blockTiles } from './fixtures/phone'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: null, end_date: null, travel_style: 'road_trip', vehicle_profile: 'car',
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null,
  cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

test('phone: the first packing items sit above the tab bar and a row is one compact line', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  for (const [i, title] of ['Tent', 'Stove', 'Sleeping bag', 'Torch'].entries()) {
    server.checklist_items.push({
      id: `c-${i}`, version: 1, trip_id: TRIP_ID, title, category: 'camping', quantity: i === 0 ? 2 : null,
      assignee_user_id: i === 0 ? 'u2' : null, checked_at: null, checked_by_user_id: null, position: i,
      created_at: NOW, updated_at: NOW, deleted_at: null,
    })
  }
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, {
    body: [
      { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' },
      { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' },
    ],
  })
  api.mock('GET', '/api/auth/me', {
    body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' },
  })

  await page.goto(`/trips/${TRIP_ID}/checklist`)
  const first = page.getByRole('checkbox', { name: /Tent/ })
  const second = page.getByRole('checkbox', { name: 'Stove' })
  await expect(first).toBeVisible()
  const tabBar = await page.getByRole('navigation', { name: 'Trip' }).boundingBox()
  const rows = page.locator('.checklist__card')
  const a = await rows.nth(0).boundingBox()
  const b = await rows.nth(1).boundingBox()
  expect(tabBar).not.toBeNull()
  // Two items are fully visible above the tab bar, with the add field, chips, Private row and tools above them.
  expect(b!.y + b!.height).toBeLessThanOrEqual(tabBar!.y)
  // One compact row: no taller than a touch target plus its padding.
  expect(a!.height).toBeLessThanOrEqual(56)
  await expect(second).toBeVisible()
  // At rest: quantity, name and assignee as text; the actions are behind one menu button.
  await expect(rows.nth(0)).toContainText('2×')
  await expect(rows.nth(0)).toContainText('Bo')
  await expect(rows.nth(0).getByRole('button')).toHaveCount(1)
})
