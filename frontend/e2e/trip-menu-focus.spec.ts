import { expect, test } from './fixtures/api'
import { blockTiles } from './fixtures/tiles'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: null, end_date: null, travel_style: 'road_trip', vehicle_profile: 'car',
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null,
  cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW,
}
const TILEJSON = { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 }

function backend(api: Parameters<typeof serveSync>[0]) {
  api.signedIn()
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-s2', 'Sintra', -9.38, 38.8)
  server.addStop('s1', 'd1', 0, 'p-s1')
  server.addStop('s2', 'd1', 1, 'p-s2')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [] })
  api.mock('GET', '/api/auth/me', {
    body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' },
  })
  api.mock('GET', '/api/ai-settings', {
    body: { active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid', hint: null, base_url: null, model: null }] },
  })
}

test.use({ viewport: { width: 1280, height: 800 } })

test('the More menu gets focus back after Quick setup and Import a plan close', async ({ page, api }) => {
  backend(api)
  await blockTiles(page)
  await page.goto(`/trips/${TRIP_ID}?overview=true`)
  const more = page.getByRole('button', { name: 'More' })
  const menu = page.getByRole('menu', { name: 'Trip actions' })

  for (const item of ['Quick setup']) {
    await more.click()
    await menu.getByRole('menuitem', { name: item }).click()
    await expect(menu).toHaveCount(0)
    // The sheet is a lazy chunk: Escape before it has mounted would reach nothing.
    await expect(page.getByRole('dialog', { name: 'Quick setup' }).getByRole('searchbox', { name: 'Search a place to stay' })).toBeFocused({ timeout: 15_000 })
    await page.keyboard.press('Escape')
    await expect(more).toBeFocused()
  }

  await more.click()
  await menu.getByRole('menuitem', { name: 'Import a plan' }).click()
  const sheet = page.getByRole('region', { name: 'Import a plan' })
  await expect(sheet).toBeVisible({ timeout: 15_000 })
  await expect.poll(() => sheet.evaluate((el) => el.contains(document.activeElement))).toBe(true)
  await page.keyboard.press('Escape')
  await expect(sheet).toHaveCount(0)
  await expect(more).toBeFocused()
})

test('the offline map download keeps running across sections and Cancel stops it', async ({ page, api }) => {
  backend(api)
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => (release = resolve))
  let tileRequests = 0
  await page.route('https://tiles.openfreemap.org/**', async (route) => {
    if (route.request().url().endsWith('/planet')) return route.fulfill({ json: TILEJSON })
    tileRequests += 1
    await gate
    return route.fulfill({ status: 200, body: '', headers: { 'access-control-allow-origin': '*' } }).catch(() => {})
  })
  await page.goto(`/trips/${TRIP_ID}?overview=true`)
  const more = page.getByRole('button', { name: 'More' })
  await more.click()
  await page.getByRole('button', { name: 'Make available offline' }).click()
  await expect.poll(() => tileRequests).toBeGreaterThan(0)
  await expect(page.getByRole('button', { name: 'Cancel' })).toBeVisible()

  const rail = page.getByRole('navigation', { name: 'Trip sections' })
  await rail.getByRole('link', { name: 'Bookings' }).click()
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}/bookings$`))
  await rail.getByRole('link', { name: 'Plan' }).click()
  await expect(page.getByRole('region', { name: 'Day plan' })).toBeVisible()

  await page.getByRole('button', { name: 'More' }).click()
  await expect(page.getByRole('progressbar')).toBeVisible()
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByRole('button', { name: /Resume download|Make available offline/ })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Cancel' })).toHaveCount(0)
  release()
})
