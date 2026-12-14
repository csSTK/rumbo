/**
 * Warms the Vite dev server for the phone project. On a cold server the first page loads discover
 * dependencies, Vite re-optimizes and reloads the page ("optimized dependencies changed"), and
 * @vitejs/plugin-react then fails with "can't detect preamble": pages stay blank for the tests that
 * happen to load first. This setup visits every route and lazy sheet the phone specs use, one
 * after the other, and repeats until a whole pass causes no re-optimization.
 */
import { type ApiMock, test } from './fixtures/api'
import { blockTiles } from './fixtures/phone'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const T = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

function backend(api: ApiMock) {
  api.signedIn()
  const trip = {
    id: T, title: 'Warm', start_date: '2027-07-12', end_date: '2027-07-14', travel_style: 'city_trip', vehicle_profile: null,
    max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null,
    cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
  }
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', T, 0)
  server.addPlace('p1', 'Alfama', -9.13, 38.71)
  server.addPlace('p2', 'Belem', -9.2, 38.69)
  server.addStop('s1', 'd1', 0, 'p1')
  server.addStop('s2', 'd1', 1, 'p2')
  server.addBooking('b1', T, { type: 'other', provider: 'Provider' })
  serveSync(api, server)
  api.mock('GET', `/api/trips/${T}/feasibility`, { body: [] })
  api.mock('GET', `/api/trips/${T}/members`, { body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }] })
  api.mock('GET', `/api/trips/${T}/invites`, { body: [] })
  api.mock('GET', `/api/trips/${T}/invite-links`, { body: [] })
  api.mock('GET', '/api/auth/me', { body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' } })
  api.mock('GET', '/api/me/calendar-account', { body: { provider: null, hint: null, status: null, providers_available: ['google', 'caldav'] } })
  api.mock('GET', '/api/documents', { body: [] })
  api.mock('GET', '/api/templates', { body: [] })
  api.mock('GET', '/api/me/visited', {
    body: { years: [], stats: { countries: 0, places: 0, trips: 0, nights: 0, km_driven: 0, km_other: 0, first_trip: null, latest_trip: null }, stats_by_year: {}, countries: [], places: [], trips: [] },
  })
  api.mock('GET', '/api/ai-settings/usage', { body: { days: 30, by_feature: [], totals: { calls: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 } } })
  api.mock('GET', '/api/ai-settings', { body: { active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid', hint: null, base_url: null, model: null }] } })
  api.mock('GET', `/api/trips/${T}/chat-sessions`, { body: [] })
  api.mock('GET', '/api/shared/tok', {
    body: { trip: { title: 'S', start_date: null, end_date: null, travel_style: 'road_trip' }, days: [], legs: [] },
  })
}

test('warm up the dev server', async ({ page, api }) => {
  // A pass takes about a minute on a fast machine; a slow one (4 shared CPUs) needs ~50 s per page load.
  test.setTimeout(1_500_000)
  backend(api)
  await blockTiles(page)
  await page.route('**/api/inbox**', (r) => r.fulfill({ json: [] }))
  await page.route('**/api/places/**', (r) => r.fulfill({ json: [] }))
  let reoptimized = 0
  page.on('console', (m) => {
    if (/optimized dependencies changed|new dependencies optimized|reloading/i.test(m.text())) reoptimized++
  })
  const routes = [
    '/', '/settings', '/settings/ai', '/settings/calendar', '/documents', '/templates', '/visited', '/inbox', '/shared/tok',
    `/trips/${T}?overview=true`, `/trips/${T}/budget`, `/trips/${T}/bookings`, `/trips/${T}/checklist`,
    `/trips/${T}/wishlist`, `/trips/${T}/members`, `/trips/${T}/story`, `/trips/${T}/today`,
  ]
  for (let pass = 0; pass < 6; pass++) {
    reoptimized = 0
    try {
    for (const route of routes) {
      await page.goto(route)
      await page.waitForFunction(() => (document.getElementById('root')?.innerText ?? '').trim().length > 0, null, { timeout: 60_000 })
      await page.waitForTimeout(700) // lazy chunks and their dependencies load after first paint
    }
    // Lazy sheets: day view with transit/explore, the assistant and the notification sheet.
    await page.goto(`/trips/${T}?overview=true`)
    const sheet = page.getByRole('region', { name: 'Day plan' })
    await sheet.getByRole('button', { name: 'Day 1', exact: true }).click({ timeout: 60_000 })
    await page.getByRole('button', { name: 'Ask the assistant' }).click({ timeout: 60_000 })
    await page.waitForTimeout(700)
    await page.goto('/')
    await page.getByRole('button', { name: /Notifications/ }).click({ timeout: 60_000 })
    await page.waitForTimeout(700)
    } catch {
      // A reload in the middle of a pass is what the warm-up is for: run another pass.
      reoptimized++
    }
    if (reoptimized === 0) return
  }
})
