import type { Page } from '@playwright/test'
import { type ApiMock, expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const RUNS = `/api/trips/${TRIP_ID}/planner-runs`
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: null, end_date: null, travel_style: 'road_trip',
  vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 } })
      : route.fulfill({ status: 200, body: '' }),
  )
}

const eta = (stop_id: string, arrival: string) => ({
  stop_id, arrival, departure: null, arrival_fixed: false, departure_fixed: false,
  duration_minutes: 60, duration_is_default: false, unknown: false, next_day: false,
})

/** Sync server with two stops; the schedule endpoint derives arrival times from the live order. */
function backend(api: ApiMock) {
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-s2', 'Sintra', -9.38, 38.8)
  server.addStop('s1', 'd1', 0, 'p-s1')
  server.addStop('s2', 'd1', 1, 'p-s2')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/days/d1/schedule`, {
    respond: () => ({
      day_id: 'd1',
      day_start: '09:00:00',
      issues: [],
      stops: server.liveStops('d1').map((s, i) => eta(s.id as string, `${String(9 + i * 2).padStart(2, '0')}:00:00`)),
    }),
  })
  api.mock('GET', '/api/ai-settings', {
    body: { active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid', hint: null, base_url: null, model: null }] },
  })
  return server
}

test('moving a stop updates the ETAs', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  const rows = sheet.getByRole('list', { name: 'Timeline of Day 1' }).locator('.stop-row')
  await expect(rows.nth(0)).toContainText('Arrives ~09:00')
  await expect(rows.nth(1)).toContainText('Arrives ~11:00')
  await sheet.getByRole('button', { name: 'Reorder Sintra' }).focus()
  await page.keyboard.press('ArrowUp')
  await expect(rows.nth(0)).toContainText('Sintra')
  await expect(rows.nth(0)).toContainText('Arrives ~09:00')
  await expect(rows.nth(1)).toContainText('Arrives ~11:00')
})

test('Fix this day: review the proposal and apply it', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  const proposed = {
    id: 'rf-1', trip_id: TRIP_ID, kind: 'reflow', status: 'proposed', prompt: '', day_id: 'd1',
    proposal: {
      day_id: 'd1', day_version: 1, assumptions: [], issues: [],
      days: [{ title: null, notes: null, stops: [{ name: 'Sintra', place_id: 'p-s2', unresolved: false, longitude: -9.38, latitude: 38.8, kind: 'sight', duration_minutes: 60, reason: 'Go early, before the crowds' }] }],
    },
    model: 'm', error: null, applied_days: [] as number[], created_by_user_id: null, created_at: NOW, updated_at: NOW,
  }
  let run: Record<string, unknown> | null = null
  api.mock('GET', RUNS, { respond: () => (run ? [run] : []) })
  api.mock('POST', RUNS, { status: 201, respond: () => (run = proposed) })
  api.mock('POST', `${RUNS}/rf-1/apply`, { respond: () => (run = { ...proposed, status: 'applied', applied_days: [0] }) })

  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await sheet.getByRole('button', { name: 'More for this day' }).click()
  await sheet.getByRole('button', { name: 'Fix this day' }).click()
  await expect(sheet.getByText('Go early, before the crowds')).toBeVisible()
  await sheet.getByRole('button', { name: 'Apply all' }).click()
  await expect(sheet.getByRole('button', { name: 'Fix this day' })).toBeVisible()
})

test('Fix this day: discard keeps the day as it is', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  const proposed = {
    id: 'rf-2', trip_id: TRIP_ID, kind: 'reflow', status: 'proposed', prompt: '', day_id: 'd1',
    proposal: { day_id: 'd1', day_version: 1, assumptions: [], issues: [], days: [{ title: null, notes: null, stops: [] }] },
    model: 'm', error: null, applied_days: [] as number[], created_by_user_id: null, created_at: NOW, updated_at: NOW,
  }
  let run: Record<string, unknown> | null = proposed
  api.mock('GET', RUNS, { respond: () => (run ? [run] : []) })
  api.mock('POST', `${RUNS}/rf-2/discard`, { respond: () => ((run = null), { ...proposed, status: 'discarded' }) })
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await sheet.getByRole('button', { name: 'More for this day' }).click()
  await sheet.getByRole('button', { name: 'Discard draft' }).click()
  await expect(sheet.getByRole('button', { name: 'Fix this day' })).toBeVisible()
  await expect(sheet.getByRole('list', { name: 'Timeline of Day 1' }).locator('.stop-row')).toHaveCount(2)
})
