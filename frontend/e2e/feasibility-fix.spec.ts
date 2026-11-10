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

test('feasibility: suggest a fix, review it as text and apply it after confirming', async ({ page, api }) => {
  api.signedIn()
  backend(api, 'valid')
  await blockTiles(page)
  api.mock('POST', `/api/trips/${TRIP_ID}/feasibility/explain`, { body: { ai: false, fallback_reason: 'error', issues: [] } })
  const run = {
    id: 'f1', trip_id: TRIP_ID, kind: 'feasibility', status: 'proposed', prompt: issue.message, model: 'm', error: null,
    applied_days: [], created_at: NOW, updated_at: NOW,
    proposal: {
      code: issue.code, message: issue.message,
      ops: [{ op: 'move', stop_id: 's2', stop_name: 'Evora', day_id: 'd2', day_label: 'Day 2', position: 0 }],
    },
  }
  api.mock('POST', `/api/trips/${TRIP_ID}/feasibility/fix`, { status: 201, body: run })
  let applied = 0
  await page.route('**/api/trips/*/planner-runs/f1/apply', (route) => {
    applied++
    return route.fulfill({ json: { ...run, status: 'applied' } })
  })
  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Warning: Day 1 has 7 h of driving.' }).click()
  const details = page.getByRole('region', { name: 'Warning details' })
  await details.getByRole('button', { name: 'Suggest a fix' }).click()
  await expect(details.getByText('Move Evora to Day 2')).toBeVisible()
  expect(applied).toBe(0)
  await details.getByRole('button', { name: 'Apply fix' }).click()
  await expect(details.getByText('Fix applied.')).toBeVisible()
  expect(applied).toBe(1)
})
