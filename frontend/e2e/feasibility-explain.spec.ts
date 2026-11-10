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
const issue = { severity: 'warning', day_id: null, stop_id: null, code: 'drive_time_exceeded', message: 'Day 1 has 7 h of driving.' }

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 } })
      : route.fulfill({ status: 200, body: '' }),
  )
}

function backend(api: Parameters<Parameters<typeof test>[2]>[0]['api'], keyStatus: string) {
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [issue] })
  api.mock('GET', '/api/ai-settings', {
    body: { active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: keyStatus, hint: null, base_url: null, model: null }] },
  })
}

test('feasibility: a warning shows AI wording and a suggestion with a valid key', async ({ page, api }) => {
  api.signedIn()
  backend(api, 'valid')
  await blockTiles(page)
  api.mock('POST', `/api/trips/${TRIP_ID}/feasibility/explain`, {
    body: {
      ai: true, fallback_reason: null,
      issues: [{ ...issue, ai_message: 'That is a long driving day.', suggestion: 'Move one stop to day 2.' }],
    },
  })
  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Warning: Day 1 has 7 h of driving.' }).click()
  const details = page.getByRole('region', { name: 'Warning details' })
  await expect(details.getByText('Day 1 has 7 h of driving.')).toBeVisible()
  await expect(details.getByText('That is a long driving day.')).toBeVisible()
  await expect(details.getByText('Move one stop to day 2.')).toBeVisible()
})

test('feasibility: without a valid key the plain warning shows and explain is not called', async ({ page, api }) => {
  api.signedIn()
  backend(api, 'not_set')
  await blockTiles(page)
  let explainCalls = 0
  await page.route('**/api/trips/*/feasibility/explain', (route) => {
    explainCalls++
    return route.fulfill({ json: { ai: false, fallback_reason: 'no_key', issues: [] } })
  })
  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Warning: Day 1 has 7 h of driving.' }).click()
  const details = page.getByRole('region', { name: 'Warning details' })
  await expect(details.getByText('Day 1 has 7 h of driving.')).toBeVisible()
  await expect(details.getByText('AI wording')).toHaveCount(0)
  expect(explainCalls).toBe(0)
})
