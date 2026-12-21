import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { blockTiles } from './fixtures/phone'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const baseTrip = {
  id: TRIP_ID,
  title: 'Lisbon weekend',
  start_date: null,
  end_date: null,
  travel_style: 'city_trip',
  vehicle_profile: null as string | null,
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
  version: 1,
  created_at: NOW,
  updated_at: NOW,
  role: 'owner',
}

async function setup(page: Page, api: Parameters<Parameters<typeof test>[2]>[0]['api']) {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip: baseTrip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-a', 'Alfama', -9.13, 38.71)
  server.addStop('s1', 'd1', 0, 'p-a')
  serveSync(api, server)
  api.mock('GET', '/api/ai-settings', {
    body: { active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid', hint: null, base_url: null, model: null }] },
  })
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [] })
  api.mock('POST', `/api/trips/${TRIP_ID}/chat-sessions`, {
    status: 201,
    body: { id: 'sess-1', trip_id: TRIP_ID, title: null, created_at: NOW, last_message_at: NOW },
  })
  api.mock('GET', '/api/chat-messages/m1/preview', {
    body: { mode: 'drive', op_indexes: [0], unsimulated_op_indexes: [], days: [], added_stops: [], removed_stops: [], moved_stops: [] },
  })
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
  await page.goto(`/trips/${TRIP_ID}`)
}

const chat = (page: Page) => page.getByRole('region', { name: 'Assistant' })

test('the proposal card buttons sit above the composer at the default height', async ({ page, api }) => {
  await setup(page, api)
  const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  await page.route('**/api/chat-sessions/sess-1/messages', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body:
        sse('text', { delta: 'Faro has a lovely old town and is an easy drive from Lisbon.' }) +
        sse('proposal', {
          message_id: 'm1',
          summary: 'Add Faro to day 1',
          ops: [{ op: 'add_stop', label: 'Add Faro' }],
          status: 'pending',
        }) +
        sse('done', { message_id: 'm1', limit_reached: false }),
    }),
  )
  await page.getByRole('button', { name: 'Ask the assistant' }).tap()
  await chat(page).getByRole('textbox', { name: 'Message' }).fill('Should I add Faro?')
  await chat(page).getByRole('button', { name: 'Send', exact: true }).tap()
  const confirm = chat(page).getByRole('button', { name: 'Confirm' })
  await expect(confirm).toBeVisible()
  const composer = chat(page).getByRole('textbox', { name: 'Message' })
  const a = (await confirm.boundingBox())!
  const b = (await composer.boundingBox())!
  expect(a.y + a.height).toBeLessThanOrEqual(b.y)
  const reject = (await chat(page).getByRole('button', { name: 'Reject' }).boundingBox())!
  expect(reject.y + reject.height).toBeLessThanOrEqual(b.y)
})

test('the empty chat shows its last starter and the context chip above the composer', async ({ page, api }) => {
  await setup(page, api)
  await page.getByRole('button', { name: 'Day 1' }).click()
  await page.getByRole('button', { name: 'Ask the assistant' }).tap()
  const composer = (await chat(page).getByRole('textbox', { name: 'Message' }).boundingBox())!
  const starters = chat(page).getByRole('group', { name: 'Suggestions', exact: true })
  await expect(starters).toBeVisible()
  // The starters may exceed the scroll area; scrolled to, the last one must clear the composer.
  await starters.getByRole('button').last().scrollIntoViewIfNeeded()
  const last = (await starters.getByRole('button').last().boundingBox())!
  expect(last.y + last.height).toBeLessThanOrEqual(composer.y)
  const chip = (await chat(page).getByRole('group', { name: 'Open in the chat: Day 1', exact: true }).boundingBox())!
  expect(chip.y + chip.height).toBeLessThanOrEqual(composer.y)
})

test('the message area is at least 40% of the sheet at the half detent on a 390x844 phone', async ({ page, api }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await setup(page, api)
  await page.getByRole('button', { name: 'Day 1' }).click()
  await page.getByRole('button', { name: 'Ask the assistant' }).tap()
  await expect(chat(page).getByRole('group', { name: 'Open in the chat: Day 1', exact: true })).toBeVisible()
  const sheet = (await chat(page).boundingBox())!
  const scroll = (await chat(page).locator('.chat__scroll').boundingBox())!
  expect(scroll.height / sheet.height).toBeGreaterThanOrEqual(0.4)
  for (const name of ['Message', 'Send']) {
    const box = (await chat(page).getByRole(name === 'Send' ? 'button' : 'textbox', { name, exact: true }).boundingBox())!
    expect(box.height).toBeGreaterThanOrEqual(44)
  }
})
