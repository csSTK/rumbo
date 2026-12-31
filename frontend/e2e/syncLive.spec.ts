import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'

const trip = {
  id: TRIP_ID,
  title: 'Portugal',
  start_date: null,
  end_date: null,
  travel_style: 'road_trip',
  vehicle_profile: 'car',
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
}

test.setTimeout(120_000)

test('another member\'s change appears without a reload, on the interval and when the app returns', async ({ page, api }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.route('https://tiles.openfreemap.org/**', (route) => route.fulfill({ status: 200, body: '' }))
  api.signedIn()
  const server = new FakeSyncServer({ trip, role: 'viewer' })
  const NOW = '2026-11-09T10:00:00Z'
  const item = (id: string, title: string, position: number) => ({
    id, version: 1, trip_id: TRIP_ID, title, category: null, assignee_user_id: null, checked_at: null,
    checked_by_user_id: null, position, created_at: NOW, updated_at: NOW, deleted_at: null,
  })
  server.legs = []
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  await page.clock.install()

  await page.goto(`/trips/${TRIP_ID}/checklist`)
  await expect(page.getByRole('heading', { name: 'Packing list' })).toBeVisible()

  // A co-traveller adds an item; nothing is pushed by this client.
  server.checklist_items.push(item('c1', 'Tent', 0))
  await page.clock.runFor(61_000)
  await expect(page.getByText('Tent', { exact: true })).toBeVisible()

  // Back from the background: the foreground pull (after the throttle) shows the next change.
  server.checklist_items.push(item('c2', 'Stove', 1))
  const setVisibility = (state: string) =>
    page.evaluate((s) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s })
      document.dispatchEvent(new Event('visibilitychange'))
    }, state)
  await setVisibility('hidden')
  await page.clock.fastForward(30_000)
  await setVisibility('visible')
  await expect(page.getByText('Stove', { exact: true })).toBeVisible()
})
