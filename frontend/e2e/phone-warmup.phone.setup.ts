/**
 * Warms the Vite dev server for the phone project. On a cold server the first page loads discover
 * dependencies, Vite re-optimizes and reloads the page ("optimized dependencies changed"), and
 * @vitejs/plugin-react then fails with "can't detect preamble": pages stay blank for the tests that
 * happen to load first. This setup visits every route and lazy sheet the phone specs use, one
 * after the other, and repeats until a whole pass causes no re-optimization.
 */
import { type ApiMock, test } from './fixtures/api'
import { mockMembersPage } from './fixtures/members'
import { blockTiles } from './fixtures/phone'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const T = '11111111-1111-4111-8111-111111111111'
const R = '22222222-2222-4222-8222-222222222222' // a road trip for Split this drive
const JOIN_TOKEN = 'join-tok'
const NOW = '2026-11-09T10:00:00Z'

const sleepPlace = (id: string, name: string, longitude: number, latitude: number, category: string) => ({
  id, name, longitude, latitude, address: null, country_code: 'ES', timezone: 'Europe/Madrid', category,
})
const candidate = (place: ReturnType<typeof sleepPlace>, distance_m: number) => ({
  place, category: place.category, distance_m, services: null, has_charger_nearby: false,
})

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
  // A second, road-trip trip whose first day overruns the drive limit, for the Split this drive sheet.
  server.trips.push({
    ...trip, id: R, title: 'Iberia', travel_style: 'road_trip', vehicle_profile: 'camper', max_drive_minutes_per_day: 240,
    deleted_at: null,
  } as never)
  server.memberships.push({ trip_id: R, role: 'owner' })
  server.addDay('r-d1', R, 0)
  server.addPlace('p3', 'Madrid', -3.7, 40.4)
  server.addPlace('p4', 'Seville', -5.98, 37.39)
  server.addStop('r-s1', 'r-d1', 0, 'p3')
  server.addStop('r-s2', 'r-d1', 1, 'p4')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${T}/feasibility`, { body: [] })
  api.mock('GET', `/api/trips/${R}/feasibility`, {
    body: [{ severity: 'warning', day_id: 'r-d1', stop_id: null, code: 'drive_time_exceeded', message: 'Day 1 has 10 h of driving.' }],
  })
  api.mock('POST', `/api/trips/${R}/feasibility/explain`, { body: { ai: false, fallback_reason: 'error', issues: [] } })
  const parking = sleepPlace('c-park', 'Area Camper Burgos', -3.7, 42.34, 'overnight_parking')
  api.mock('POST', `/api/trips/${R}/days/r-d1/overnight-suggestions`, {
    body: {
      travel_style: 'road_trip', limit_minutes: 240, total_minutes: 400,
      nights: [{ index: 1, longitude: -3.7, latitude: 42.34, drive_minutes: 200, stop_ids: ['r-s1'], candidates: [candidate(parking, 1200)] }],
      last_part_minutes: 200, last_part_stop_ids: ['r-s2'],
    },
  })
  api.mock('GET', `/api/trips/${T}/members`, { body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }] })
  mockMembersPage(api, T)
  api.mock('GET', `/api/trips/${T}/planner-runs`, { body: [] })
  api.mock('GET', `/api/join/${JOIN_TOKEN}`, {
    body: { trip_title: 'Lofoten', owner_name: 'Ada', role: 'editor', start_date: '2027-07-01', end_date: '2027-07-05', already_member: false },
  })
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
    '/', '/settings', '/settings/ai', '/settings/calendar', '/documents', '/templates', '/visited', '/inbox', '/shared/tok', `/join/${JOIN_TOKEN}`,
    `/trips/${T}?overview=true`, `/trips/${T}/budget`, `/trips/${T}/bookings`, `/trips/${T}/bookings/new`, `/trips/${T}/checklist`,
    `/trips/${T}/wishlist`, `/trips/${T}/essentials`, `/trips/${T}/members`, `/trips/${T}/story`, `/trips/${T}/today`,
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
    // Plan import (trip menu) and Split this drive (the road trip's drive warning).
    await page.goto(`/trips/${T}`)
    await page.getByRole('button', { name: 'More', exact: true }).click({ timeout: 60_000 })
    await page.getByRole('menuitem', { name: 'Import a plan' }).click({ timeout: 60_000 })
    await page.getByRole('region', { name: 'Import a plan' }).getByRole('textbox', { name: 'Your plan' }).waitFor({ timeout: 60_000 })
    await page.waitForTimeout(700)
    await page.goto(`/trips/${R}`)
    const road = page.getByRole('region', { name: 'Day plan' })
    await road.getByRole('button', { name: 'Warning: Day 1 has 10 h of driving.' }).click({ timeout: 60_000 })
    await road.getByRole('region', { name: 'Warning details' }).getByRole('button', { name: 'Split this drive' }).click({ timeout: 60_000 })
    await page.getByRole('dialog', { name: 'Split this drive' }).waitFor({ timeout: 60_000 })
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
