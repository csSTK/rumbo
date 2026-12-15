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
const query = {
  kind: 'flight', from: { name: 'Lisbon', lat: 38.72, lon: -9.14 }, to: { name: 'Porto', lat: 41.15, lon: -8.61 },
  place: null, depart_date: '2027-05-01', return_date: null, check_in: null, check_out: null, travellers: null,
}

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 } })
      : route.fulfill({ status: 200, body: '' }),
  )
}

async function setup(
  page: Page,
  api: Parameters<Parameters<typeof test>[2]>[0]['api'],
  travel: unknown | unknown[],
  text = 'Here are some options.',
) {
  const travels = Array.isArray(travel) ? travel : [travel]
  api.signedIn()
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', '/api/ai-settings', {
    body: {
      active_provider: 'anthropic',
      providers: [{ provider: 'anthropic', status: 'valid', hint: null, base_url: null, model: null }],
      web_search_enabled: false,
      web_search_supported: true,
    },
  })
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [] })
  api.mock('POST', `/api/trips/${TRIP_ID}/chat-sessions`, { status: 201, body: session })
  await blockTiles(page)
  await page.route('**/api/chat-sessions/sess-1/messages', (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    return route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body:
        sse('text', { delta: text }) +
        sse('done', { message_id: 'm1', limit_reached: false, places: [], travel_results: travels }),
    })
  })
}

async function ask(page: Page) {
  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const chat = page.getByRole('region', { name: 'Assistant' })
  await chat.getByRole('textbox', { name: 'Message' }).fill('Find flights Lisbon to Porto')
  await chat.getByRole('button', { name: 'Send', exact: true }).click()
  return chat
}

test('travel search: a web reply shows a result card and search links', async ({ page, api }) => {
  await setup(page, api, {
    query, mode: 'web', reason: null, error: null,
    results: [{
      kind: 'flight', title: 'TAP TP1932 direct', provider: 'TAP Air Portugal', depart_at: '2027-05-01T09:30',
      arrive_at: '2027-05-01T10:25', check_in: null, check_out: null, price: 89, currency: 'EUR',
      price_is_estimate: true, url: 'https://www.flytap.com/offer/1',
    }],
  })
  const chat = await ask(page)
  const cards = chat.getByRole('region', { name: 'Travel options' })
  const card = cards.getByRole('link', { name: /TAP TP1932 direct/ })
  await expect(card).toBeVisible()
  await expect(card).toHaveAttribute('target', '_blank')
  await expect(card).toHaveAttribute('rel', 'noopener noreferrer')
  await expect(cards.getByText('flytap.com')).toBeVisible()
  await expect(cards.getByRole('link', { name: /^Google Flights/ })).toBeVisible()
})

test('travel search: a links-only reply explains how to turn web search on', async ({ page, api }) => {
  await setup(page, api, { query, mode: 'links', reason: 'disabled', error: null, results: [] })
  const chat = await ask(page)
  const cards = chat.getByRole('region', { name: 'Travel options' })
  await expect(cards.getByText(/Web search is off/)).toBeVisible()
  await expect(cards.getByRole('link', { name: 'Open AI settings' })).toHaveAttribute('href', '/settings/ai')
  await expect(cards.getByRole('link', { name: /^Google Flights/ })).toBeVisible()
  await expect(cards.getByRole('listitem')).toHaveCount(0)
})

test('travel search: an unsupported provider hint links to the AI settings', async ({ page, api }) => {
  await setup(page, api, { query, mode: 'links', reason: 'unsupported', error: null, results: [] })
  const chat = await ask(page)
  const cards = chat.getByRole('region', { name: 'Travel options' })
  await expect(cards.getByText(/has no web search/)).toBeVisible()
  await expect(cards.getByRole('link', { name: 'Open AI settings' })).toHaveAttribute('href', '/settings/ai')
})

test('travel search: a failed search says so and keeps the links', async ({ page, api }) => {
  await setup(page, api, { query, mode: 'links', reason: null, error: 'search_failed', results: [] })
  const chat = await ask(page)
  const cards = chat.getByRole('region', { name: 'Travel options' })
  await expect(cards.getByText(/did not work this time/)).toBeVisible()
  await expect(cards.getByRole('link', { name: /^Google Flights/ })).toBeVisible()
})

test('travel search: three stays in one reply show three headings, one limit note and no markdown link text', async ({ page, api }) => {
  const stay = (place: string, checkIn: string, checkOut: string) => ({
    query: {
      kind: 'accommodation', from: null, to: null, place: { name: place, lat: 38.7, lon: -9.1 }, depart_date: null,
      return_date: null, check_in: checkIn, check_out: checkOut, travellers: 2,
    },
  })
  const found = {
    ...stay('Porto', '2027-05-01', '2027-05-03'), mode: 'web', reason: null, error: null,
    results: [{
      kind: 'accommodation', title: 'Hotel Aliados', provider: 'Booking.com', depart_at: null, arrive_at: null,
      check_in: '2027-05-01', check_out: '2027-05-03', price: 239.6, currency: 'EUR', price_basis: 'per_night',
      note: 'Breakfast included', price_is_estimate: true, url: 'https://www.booking.com/hotel/pt/aliados.html',
    }],
  }
  const lisbon = { ...stay('Lisbon', '2027-05-03', '2027-05-05'), mode: 'links', reason: null, error: 'search_limit', results: [] }
  const faro = { ...stay('Faro', '2027-05-05', '2027-05-07'), mode: 'links', reason: null, error: 'search_limit', results: [] }
  await setup(page, api, [found, lisbon, faro], 'See [the Aliados page](https://www.booking.com/hotel/pt/aliados.html) first.')
  const chat = await ask(page)
  const cards = chat.getByRole('region', { name: 'Travel options' })
  const headings = cards.getByRole('heading', { level: 3 })
  await expect(headings).toHaveCount(3)
  await expect(headings.nth(0)).toContainText('Porto')
  await expect(headings.nth(1)).toContainText('Lisbon')
  await expect(headings.nth(2)).toContainText('Faro')
  await expect(cards.getByText(/That is the most travel searches for one message/)).toHaveCount(1)
  await expect(cards.getByText('approx. €240 per night')).toBeVisible()
  // the result's domain repeats its provider (Booking.com), so no separate domain line
  await expect(cards.getByText('booking.com', { exact: true })).toHaveCount(0)
  await expect(cards.getByText('Booking.com', { exact: true })).toHaveCount(1)
  await expect(cards.getByRole('link', { name: /^Trip\.com/ })).toHaveCount(3)
  await expect(chat.locator('.chat__md-p', { hasText: 'See the Aliados page first.' })).toBeVisible()
  await expect(chat.getByRole('link', { name: 'the Aliados page' })).toHaveCount(0)
  // the screen reader status region announces the same plain text, never the URL or markdown syntax
  await expect(chat.getByRole('status').filter({ hasText: 'See the Aliados page first.' })).toHaveCount(1)
  await expect(chat.getByText('https://www.booking.com/hotel/pt/aliados.html')).toHaveCount(0)
  await expect(chat.getByText('](')).toHaveCount(0)
})
