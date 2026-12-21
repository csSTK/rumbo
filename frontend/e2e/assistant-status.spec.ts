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
const session = { id: 'sess-1', trip_id: TRIP_ID, title: null, created_at: NOW, last_message_at: NOW }
const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 } })
      : route.fulfill({ status: 200, body: '' }),
  )
}

// Day 1 has a stop, day 2 is empty, no stays yet: the card lists "No route yet" (sends a prompt)
// and "1 day without stops" (opens day 2).
async function setup(page: Page, api: Parameters<Parameters<typeof test>[2]>[0]['api']) {
  api.signedIn()
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addDay('d2', TRIP_ID, 1)
  server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
  server.addStop('s1', 'd1', 0, 'p-s1')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', '/api/ai-settings', {
    body: { active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid', hint: null, base_url: null, model: null }] },
  })
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [] })
  await blockTiles(page)
}

test('assistant status card: a prompt line sends its message', async ({ page, api }) => {
  await setup(page, api)
  api.mock('POST', `/api/trips/${TRIP_ID}/chat-sessions`, { status: 201, body: session })
  const bodies: unknown[] = []
  await page.route('**/api/chat-sessions/sess-1/messages', (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    bodies.push(route.request().postDataJSON())
    return route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: sse('text', { delta: 'Let us plan it.' }) + sse('done', { message_id: 'm1', limit_reached: false }),
    })
  })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const chat = page.getByRole('region', { name: 'Assistant' })
  const status = chat.getByRole('region', { name: 'What is still missing' })
  await expect(status.getByRole('button', { name: /1 day without stops/ })).toBeVisible()
  await status.getByRole('button', { name: /No route yet/ }).click()
  await expect(chat.getByRole('list', { name: 'Conversation' }).locator('> [role="listitem"]').filter({ hasText: 'Let us plan it.' })).toBeVisible()
  expect(JSON.stringify(bodies)).toContain('Help me plan the route for this trip.')
})

test('assistant status card: a day line opens that day in the planner', async ({ page, api }) => {
  await setup(page, api)
  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const chat = page.getByRole('region', { name: 'Assistant' })
  await chat.getByRole('region', { name: 'What is still missing' }).getByRole('button', { name: /1 day without stops/ }).click()
  await expect(chat).toHaveCount(0)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await expect(sheet.getByRole('button', { name: 'Day 2', exact: true })).toHaveAttribute('aria-expanded', 'true')
})
