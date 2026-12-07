import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: null, end_date: null, travel_style: 'road_trip',
  vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}
const RUNS = `/api/trips/${TRIP_ID}/planner-runs`

const proposal = {
  days: [
    {
      title: 'Lisbon to Porto',
      notes: null,
      stops: [{ name: 'Porto', place_id: 'p-porto', unresolved: false, longitude: -8.61, latitude: 41.15, kind: 'sight', duration_minutes: 90, reason: 'Ribeira' }],
    },
  ],
  assumptions: [],
  issues: [{ severity: 'warning', code: 'drive_time_exceeded', message: 'Long drive on day 1', day_index: 0, stop_index: null }],
}
const proposedRun = {
  id: 'run-1', trip_id: TRIP_ID, kind: 'draft', status: 'proposed', prompt: 'Lisbon to Porto', proposal,
  model: 'm', error: null, applied_days: [] as number[], created_by_user_id: null, created_at: NOW, updated_at: NOW,
}

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 } })
      : route.fulfill({ status: 200, body: '' }),
  )
}

function backend(api: Parameters<Parameters<typeof test>[2]>[0]['api'], role = 'owner') {
  const server = new FakeSyncServer({ trip: { ...trip, role }, role })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
  server.addStop('s1', 'd1', 0, 'p-s1')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', '/api/ai-settings', {
    body: { active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid', hint: null, base_url: null, model: null }] },
  })
  return server
}

test('planner: draft a trip, see it on the map with issues, apply a day', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)
  await blockTiles(page)
  let run: Record<string, unknown> | null = null
  api.mock('GET', RUNS, { respond: () => (run ? [run] : []) })
  api.mock('POST', RUNS, {
    status: 201,
    respond: () => {
      run = { ...proposedRun, status: 'running', proposal: null }
      setTimeout(() => (run = proposedRun), 500)
      return run
    },
  })
  api.mock('POST', `${RUNS}/run-1/apply`, {
    respond: () => {
      server.addPlace('p-porto', 'Porto', -8.61, 41.15) // only now does the device learn the place
      server.addStop('s2', 'd1', 1, 'p-porto')
      run = { ...proposedRun, status: 'applied', applied_days: [0] }
      return run
    },
  })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Draft an itinerary' }).click()
  const sheet = page.getByRole('region', { name: 'AI draft' })
  await sheet.getByRole('textbox', { name: 'What should the trip look like?' }).fill('Lisbon to Porto')
  await sheet.getByRole('button', { name: 'Draft trip' }).click()
  await expect(sheet.getByRole('status', { name: 'Drafting your itinerary' })).toBeVisible()

  await expect(sheet.getByRole('button', { name: 'Apply all' })).toBeVisible({ timeout: 15_000 }) // one-day proposal: one Apply action
  await expect(sheet.getByText('Long drive on day 1')).toBeVisible()
  await expect(page.getByRole('img', { name: 'Proposed: Porto' })).toBeVisible() // drawn from the proposal's coordinates

  await sheet.getByRole('button', { name: 'Apply all' }).click()
  await expect(sheet.getByText('Applied to the itinerary')).toBeVisible()
  await sheet.getByRole('button', { name: 'Close draft' }).click()
  await expect(page.getByRole('button', { name: 'Draft an itinerary' })).toBeFocused()
  const day = page.getByRole('region', { name: 'Day plan' })
  await day.getByRole('button', { name: 'Day 1', exact: true }).click()
  await expect(day.getByRole('list', { name: 'Timeline of Day 1' }).locator('.stop-row')).toHaveCount(2)
})

test('planner: a daily limit error is shown', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  api.mock('GET', RUNS, { body: [] })
  api.mock('POST', RUNS, { status: 429, body: { code: 'AI_DAILY_LIMIT', message: 'limit' } })
  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Draft an itinerary' }).click()
  const sheet = page.getByRole('region', { name: 'AI draft' })
  await sheet.getByRole('textbox', { name: 'What should the trip look like?' }).fill('anything')
  await sheet.getByRole('button', { name: 'Draft trip' }).click()
  await expect(sheet.getByRole('alert')).toHaveText('Daily AI limit reached.')
})

test('planner: a viewer sees the proposal read-only', async ({ page, api }) => {
  api.signedIn()
  backend(api, 'viewer')
  await blockTiles(page)
  api.mock('GET', RUNS, { body: [proposedRun] })
  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Draft an itinerary' }).click()
  const sheet = page.getByRole('region', { name: 'AI draft' })
  await expect(sheet.getByText('Lisbon to Porto', { exact: true }).first()).toBeVisible()
  await expect(sheet.getByRole('button', { name: /apply|discard|draft trip/i })).toHaveCount(0)
})

test('planner: a proposed lodging is listed under its stay', async ({ page, api }) => {
  api.signedIn()
  backend(api, 'viewer')
  await blockTiles(page)
  const withLodging = {
    ...proposedRun,
    proposal: {
      ...proposal,
      issues: [],
      stays: [
        {
          name: 'Porto', place_id: 'p-porto', unresolved: false, nights: 1,
          lodgings: [{ name: 'Hotel Ribeira', place_id: 'h-ribeira', longitude: null, latitude: null, first_night: 0, last_night: 0 }],
        },
      ],
    },
  }
  api.mock('GET', RUNS, { body: [withLodging] })
  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Draft an itinerary' }).click()
  const sheet = page.getByRole('region', { name: 'AI draft' })
  await expect(sheet.getByRole('list', { name: 'Lodgings' }).getByText('Hotel Ribeira')).toBeVisible()
  await expect(sheet.getByText('Night 1', { exact: true })).toBeVisible()
})

test('planner: starting a second draft while two run shows the server conflict', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  api.mock('GET', RUNS, { body: [] })
  api.mock('POST', RUNS, {
    status: 409,
    body: { code: 'conflict', message: 'Two drafts are already running for this trip. Wait for one to finish.' },
  })
  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Draft an itinerary' }).click()
  const sheet = page.getByRole('region', { name: 'AI draft' })
  await sheet.getByRole('textbox', { name: 'What should the trip look like?' }).fill('a third try')
  await sheet.getByRole('button', { name: 'Draft trip' }).click()
  await expect(sheet.getByRole('alert')).toHaveText('Two drafts are already running for this trip. Wait for one to finish.')
})
