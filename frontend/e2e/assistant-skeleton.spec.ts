import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'
import { setPlanView } from './fixtures/planView'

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

const ops = [
  {
    op: 'add_stay', label: 'Add stay Lisbon', code: 'add_stay',
    params: { name: 'Lisbon', nights: 2, first: 2, last: 3, appended: 2 },
  },
  {
    op: 'add_stay', label: 'Add stay Porto', code: 'add_stay',
    params: { name: 'Porto', nights: 1, first: 4, last: 4, appended: 1 },
  },
  {
    op: 'add_transport', label: 'Add flight', code: 'add_transport',
    params: {
      mode: 'flight', from: 'Hamburg', to: 'Lisbon', departs: '2027-06-01T10:00', arrives: '2027-06-01T11:30',
      from_zone: 'Europe/Berlin', to_zone: 'Europe/Lisbon', starts_at: '2027-06-01T08:00:00+00:00',
      ends_at: '2027-06-01T10:30:00+00:00', estimated: true,
    },
  },
]
const proposal = { summary: 'Skeleton for Portugal', ops }

function backend(api: Parameters<Parameters<typeof test>[2]>[0]['api'], role: 'owner' | 'viewer') {
  const server = new FakeSyncServer({ trip: { ...trip, role }, role })
  server.addPlace('p-ham', 'Hamburg', 10, 53.5)
  server.addPlace('p-lis', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-por', 'Porto', -8.61, 41.15)
  for (const p of server.places) p.timezone = { 'p-ham': 'Europe/Berlin' }[p.id as string] ?? 'Europe/Lisbon'
  server.addDay('d1', TRIP_ID, 0)
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', '/api/ai-settings', {
    body: { active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid', hint: null, base_url: null, model: null }] },
  })
  return server
}

/** What the server does when the proposal is confirmed: two stays, their days, the flight and day titles. */
function applySkeleton(server: FakeSyncServer) {
  server.addStay('A', TRIP_ID, 0, 'p-lis', 2)
  server.addStay('B', TRIP_ID, 1, 'p-por', 1)
  server.addDay('d2', TRIP_ID, 1, 'A')
  server.addDay('d3', TRIP_ID, 2, 'A')
  server.addDay('d4', TRIP_ID, 3, 'B')
  const titles: Record<string, string> = { d1: 'Fly to Lisbon', d2: 'Alfama walk', d4: 'Porto and port wine' }
  for (const d of server.days) {
    if (titles[d.id as string]) Object.assign(d, { title: titles[d.id as string], version: (d.version as number) + 1 })
  }
  server.addBooking('b-flight', TRIP_ID, {
    type: 'flight', start_place_id: 'p-ham', end_place_id: 'p-lis',
    starts_at: '2027-06-01T08:00:00.000Z', ends_at: '2027-06-01T10:30:00.000Z', details: { flight_number: 'TP 573' },
  })
}

test('assistant: a skeleton proposal is confirmed and the planner shows stays, travel day and titles', async ({ page, api }) => {
  await page.clock.setFixedTime(NOW) // before the trip, so the Plan view is not replaced by Today
  api.signedIn()
  const server = backend(api, 'owner')
  await blockTiles(page)
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [] })
  api.mock('POST', `/api/trips/${TRIP_ID}/chat-sessions`, { status: 201, body: session })
  await page.route('**/api/chat-sessions/sess-1/messages', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: sse('text', { delta: 'Here is a skeleton.' }) + sse('proposal', { message_id: 'm1', ...proposal, status: 'pending' }) + sse('done', { message_id: 'm1', limit_reached: false }),
    }),
  )
  api.mock('GET', '/api/chat-messages/m1/preview', { respond: (r) => ({ mode: null, op_indexes: (new URL(r.url()).searchParams.get('ops') ?? '').split(',').map(Number), unsimulated_op_indexes: [], days: [], added_stops: [], removed_stops: [], moved_stops: [] }) })
  api.mock('POST', '/api/chat-messages/m1/confirm', {
    respond: () => {
      applySkeleton(server)
      return { message: { id: 'm1', role: 'assistant', content: [], proposal, proposal_status: 'confirmed', created_at: NOW }, applied: 3 }
    },
  })

  await setPlanView(page, TRIP_ID, 'days')
  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const chat = page.getByRole('region', { name: 'Assistant' })
  await chat.getByRole('textbox', { name: 'Message' }).fill('Fly to Lisbon, then Porto')
  await chat.getByRole('button', { name: 'Send', exact: true }).click()

  const card = chat.getByRole('group', { name: 'Proposed changes' })
  await expect(card.getByText('Stay in Lisbon for 2 nights (days 2-3)')).toBeVisible()
  await expect(card.getByText('Stay in Porto for 1 night (day 4)')).toBeVisible()
  await expect(card.getByText(/^Flight Hamburg to Lisbon, .* 10:00 AM-11:30 AM/)).toBeVisible()
  await expect(card.getByText('Estimated times')).toBeVisible()
  await expect(card.getByText(/adds 2 days, the trip then ends 06\/03\/2027/)).toBeVisible()
  await expect(card.getByText(/adds 1 day, the trip then ends 06\/04\/2027/)).toBeVisible()
  await card.getByRole('button', { name: 'Confirm' }).click()
  await expect(card.getByText('Applied')).toBeVisible()
  await chat.getByRole('button', { name: 'Back to trip' }).click()

  const sheet = page.getByRole('region', { name: 'Day plan' })
  const lisbon = sheet.getByRole('group', { name: 'Stay Lisbon' })
  const porto = sheet.getByRole('group', { name: 'Stay Porto' })
  await expect(lisbon.getByText('2 nights')).toBeVisible()
  await expect(porto.getByText('1 night')).toBeVisible()
  const travel = sheet.getByRole('group', { name: 'Travel days' })
  await expect(travel.getByRole('button', { name: /^Day 1: Fly to Lisbon/ })).toBeVisible()
  await expect(travel.getByText(/Departs .*10:00/)).toBeVisible()
  await expect(lisbon.getByRole('button', { name: 'Day 2: Alfama walk' })).toBeVisible()
  await expect(lisbon.getByRole('button', { name: 'Day 3', exact: true })).toBeVisible()
  await expect(porto.getByRole('button', { name: 'Day 4: Porto and port wine' })).toBeVisible()

  // The editor renames day 3 from its day view; the title shows in its day row.
  await lisbon.getByRole('button', { name: 'Day 3', exact: true }).click()
  await sheet.getByRole('button', { name: 'Rename Day 3' }).click()
  await sheet.getByRole('textbox', { name: 'Day title' }).fill('Sintra day trip')
  await page.keyboard.press('Enter')
  await expect(sheet.getByRole('heading', { name: 'Sintra day trip' })).toBeVisible()
  await expect.poll(() => server.days.find((d) => d.id === 'd3')?.title).toBe('Sintra day trip')
  await expect(lisbon.getByRole('button', { name: 'Day 3: Sintra day trip' })).toBeVisible()
})

test('assistant: a viewer sees day titles but cannot rename a day', async ({ page, api }) => {
  await page.clock.setFixedTime(NOW)
  api.signedIn()
  const server = backend(api, 'viewer')
  applySkeleton(server)
  await blockTiles(page)
  await setPlanView(page, TRIP_ID, 'days')
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  const lisbon = sheet.getByRole('group', { name: 'Stay Lisbon' })
  await expect(lisbon.getByRole('button', { name: 'Day 2: Alfama walk' })).toBeVisible()
  await lisbon.getByRole('button', { name: 'Day 2: Alfama walk' }).click()
  await expect(sheet.getByRole('heading', { name: 'Alfama walk' })).toBeVisible()
  await expect(sheet.getByRole('button', { name: /^Rename Day/ })).toHaveCount(0)
})
