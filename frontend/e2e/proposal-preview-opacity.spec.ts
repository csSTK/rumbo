import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: '2027-06-01', end_date: '2027-06-01', travel_style: 'city_trip',
  vehicle_profile: null, max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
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

test('assistant: a proposal previews added and removed stops with their reduced computed opacity', async ({ page, api }) => {
  await page.clock.setFixedTime(NOW)
  api.signedIn()
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addPlace('p-lis', 'Lisbon', -9.14, 38.72)
  server.addDay('d1', TRIP_ID, 0)
  server.addStop('s1', 'd1', 0, 'p-lis')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', '/api/ai-settings', {
    body: { active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid', hint: null, base_url: null, model: null }] },
  })
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [] })
  api.mock('POST', `/api/trips/${TRIP_ID}/chat-sessions`, { status: 201, body: session })
  const proposal = {
    summary: 'Swap Lisbon for Faro',
    ops: [{ op: 'remove_stop', label: 'Remove Lisbon' }, { op: 'add_stop', label: 'Add Faro' }],
  }
  await page.route('**/api/chat-sessions/sess-1/messages', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: sse('text', { delta: 'Faro instead.' }) + sse('proposal', { message_id: 'm1', ...proposal, status: 'pending' }) + sse('done', { message_id: 'm1', limit_reached: false }),
    }),
  )
  api.mock('GET', '/api/chat-messages/m1/preview', {
    body: {
      mode: null, op_indexes: [0, 1], unsimulated_op_indexes: [], days: [], moved_stops: [],
      added_stops: [{ op_index: 1, stop_id: null, day_id: 'd1', name: 'Faro', lat: 38.725, lon: -9.135 }],
      removed_stops: [{ op_index: 0, stop_id: 's1', day_id: 'd1', name: 'Lisbon', lat: 38.72, lon: -9.14 }],
    },
  })
  await blockTiles(page)
  await page.goto(`/trips/${TRIP_ID}`)

  const plain = page.locator('.trip-map__marker[data-marker-id="s1"]')
  await expect(plain).toBeVisible()
  await expect.poll(() => plain.evaluate((el) => getComputedStyle(el).opacity)).toBe('1')

  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const chat = page.getByRole('region', { name: 'Assistant' })
  await chat.getByRole('textbox', { name: 'Message' }).fill('Swap Lisbon for Faro')
  await chat.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(chat.getByRole('group', { name: 'Proposed changes' })).toBeVisible()

  const added = page.locator('.trip-map__marker[data-preview-added]')
  const removed = page.locator('.trip-map__marker[data-preview-removed]')
  await expect(added).toBeAttached()
  await expect(removed).toBeAttached()
  const tokens = await page.evaluate(() => {
    const style = getComputedStyle(document.documentElement)
    return { ghost: style.getPropertyValue('--opacity-ghost').trim(), faded: style.getPropertyValue('--opacity-faded').trim() }
  })
  expect(Number(tokens.ghost)).toBeLessThan(1)
  expect(Number(tokens.faded)).toBeLessThan(1)
  // MapLibre writes the inline opacity of every marker; the preview values must be the ones it writes.
  await expect.poll(() => added.evaluate((el) => getComputedStyle(el).opacity)).toBe(tokens.ghost)
  await expect.poll(() => removed.evaluate((el) => getComputedStyle(el).opacity)).toBe(tokens.faded)
})
