import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const HINTS = `/api/trips/${TRIP_ID}/days/d1/hints`
const AI_HINTS = `/api/trips/${TRIP_ID}/days/d1/hints/ai`

const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: null, end_date: null, travel_style: 'road_trip',
  vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

const hostel = {
  id: 'poi-hostel',
  name: 'Hostel Lisbon Central',
  longitude: -9.14,
  latitude: 38.72,
  address: null,
  country_code: 'PT',
  timezone: 'Europe/Lisbon',
  category: 'hostel',
  opening_hours: null,
  details: {},
}

const campsite = {
  id: 'poi-camp',
  name: 'Camping Sintra',
  longitude: -9.38,
  latitude: 38.8,
  address: 'Estrada da Pena 1',
  country_code: 'PT',
  timezone: 'Europe/Lisbon',
  category: 'campsite',
  opening_hours: null,
  details: {},
}

const hints = {
  anchor: { name: 'Lisbon', longitude: -9.14, latitude: 38.72 },
  options: [hostel, campsite],
  links: [
    { kind: 'accommodation', provider: 'hostelworld', label: 'Hostelworld search', url: 'https://www.hostelworld.com/s?q=Lisbon' },
    { kind: 'transport', provider: 'flixbus', label: 'FlixBus search', url: 'https://www.flixbus.com/?from=Lisbon' },
    { kind: 'transport', provider: 'rome2rio', label: 'Unsafe link', url: 'javascript:alert(1)' },
  ],
}

const aiSettingsWithKey = {
  active_provider: 'anthropic',
  providers: [
    { provider: 'anthropic', status: 'valid', hint: '…1234', base_url: null, model: null, default_model: null },
  ],
  web_search_enabled: false,
  web_search_supported: false,
}

const aiTips = {
  ai: true,
  fallback_reason: null,
  hints: [
    { text: 'Book the hostel dorm early, it fills in summer.', kind: 'accommodation', url: 'https://www.hostelworld.com/tip' },
    { text: 'Take the early train to avoid the queue.', kind: 'transport', url: 'javascript:alert(2)' },
  ],
}

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 } })
      : route.fulfill({ status: 200, body: '' }),
  )
}

/** One road trip with one day holding one stop; the day tools live under 'More for this day'. */
function backend(api: Parameters<typeof serveSync>[0], role: 'owner' | 'viewer' = 'owner') {
  api.signedIn()
  const server = new FakeSyncServer({ trip: { ...trip, role }, role })
  server.addPlace('p-lis', 'Lisbon', -9.14, 38.72)
  server.addDay('d1', TRIP_ID, 0)
  server.addStop('s1', 'd1', 0, 'p-lis')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [] })
  api.mock('POST', `/api/trips/${TRIP_ID}/legs/recompute`, { body: [] })
  return server
}

async function openIdeas(page: Page) {
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await sheet.getByRole('button', { name: 'More for this day' }).click()
  return page.getByRole('region', { name: 'Budget ideas' })
}

test('budget ideas list nearby places with their kind and only safe links, and offer no AI without a key', async ({ page, api }) => {
  backend(api)
  await blockTiles(page)
  api.mock('GET', HINTS, { body: hints })

  const ideas = await openIdeas(page)
  await expect(ideas.getByText('Hostel Lisbon Central')).toBeVisible()
  // No address: the place's kind is shown; with an address the address is shown instead.
  await expect(ideas.getByText('Hostel', { exact: true })).toBeVisible()
  await expect(ideas.getByText('Estrada da Pena 1')).toBeVisible()

  await expect(ideas.getByRole('link', { name: 'Hostelworld search (opens in a new tab)', exact: true })).toHaveAttribute(
    'href',
    'https://www.hostelworld.com/s?q=Lisbon',
  )
  await expect(ideas.getByRole('link', { name: 'FlixBus search (opens in a new tab)', exact: true })).toHaveAttribute('target', '_blank')
  // Server-provided URLs are rendered only when they are http(s): the javascript: link is dropped.
  await expect(ideas.getByRole('link', { name: 'Unsafe link' })).toHaveCount(0)

  await expect(ideas.getByRole('button', { name: 'Get AI ideas' })).toHaveCount(0)
})

test('adding an idea writes it to the day as a sleep stop', async ({ page, api }) => {
  const server = backend(api)
  // The real server upserts the idea's place on add; the fake needs it for the derived route legs.
  server.addPlace('poi-hostel', 'Hostel Lisbon Central', -9.14, 38.72)
  await blockTiles(page)
  api.mock('GET', HINTS, { body: hints })

  const ideas = await openIdeas(page)
  await ideas.getByRole('button', { name: 'Add Hostel Lisbon Central as stop', exact: true }).click()

  await expect(ideas.getByRole('status').filter({ hasText: 'Added Hostel Lisbon Central to Day 1.' })).toBeVisible()
  await expect.poll(() => server.liveStops('d1').map((s) => s.kind)).toEqual(['sight', 'sleep'])
  // The stop shows in the day's timeline (the ideas list keeps its own row for the place).
  const timeline = page.getByRole('region', { name: 'Day plan' }).getByRole('list', { name: 'Timeline of Day 1' })
  await expect(timeline.locator('.stop-row')).toHaveCount(2)
  await expect(timeline.getByText('Hostel Lisbon Central')).toBeVisible()
})

test('a viewer reads the ideas without add buttons', async ({ page, api }) => {
  backend(api, 'viewer')
  await blockTiles(page)
  api.mock('GET', HINTS, { body: hints })

  const ideas = await openIdeas(page)
  await expect(ideas.getByText('Hostel Lisbon Central')).toBeVisible()
  await expect(ideas.getByRole('button', { name: /as stop$/ })).toHaveCount(0)
})

test('shows a retry when the ideas fail to load', async ({ page, api }) => {
  backend(api)
  await blockTiles(page)
  // The fixture fixes one status per mock, so the first answer is a failure at the network level.
  let fail = true
  await page.route(`**${HINTS}`, (route) =>
    fail ? route.fulfill({ status: 500, json: { code: 'boom', message: 'boom' } }) : route.fulfill({ json: hints }),
  )

  const ideas = await openIdeas(page)
  await expect(ideas.getByRole('alert').getByText('Could not load budget ideas.')).toBeVisible()
  fail = false
  await ideas.getByRole('button', { name: 'Retry' }).click()
  await expect(ideas.getByText('Hostel Lisbon Central')).toBeVisible()
})

test('AI tips are fetched only on demand and keep only safe links', async ({ page, api }) => {
  backend(api)
  await blockTiles(page)
  api.mock('GET', HINTS, { body: hints })
  api.mock('GET', '/api/ai-settings', { body: aiSettingsWithKey })
  let calls = 0
  api.mock('POST', AI_HINTS, { respond: () => ((calls += 1), aiTips) })

  const ideas = await openIdeas(page)
  await expect(ideas.getByRole('button', { name: 'Get AI ideas' })).toBeVisible()
  expect(calls).toBe(0)

  await ideas.getByRole('button', { name: 'Get AI ideas' }).click()
  await expect(ideas.getByText('Book the hostel dorm early, it fills in summer.')).toBeVisible()
  await expect(ideas.getByText('Take the early train to avoid the queue.')).toBeVisible()
  expect(calls).toBe(1)
  // Only the tip with an http(s) URL gets an 'Open link'.
  await expect(ideas.getByRole('link', { name: 'Open link' })).toHaveCount(1)
  await expect(ideas.getByRole('link', { name: 'Open link' })).toHaveAttribute('href', 'https://www.hostelworld.com/tip')
  await expect(ideas.getByRole('button', { name: 'Get AI ideas' })).toHaveCount(0)
})

test('a rate-limited AI request shows a short message and no tips', async ({ page, api }) => {
  backend(api)
  await blockTiles(page)
  api.mock('GET', HINTS, { body: hints })
  api.mock('GET', '/api/ai-settings', { body: aiSettingsWithKey })
  api.mock('POST', AI_HINTS, { status: 429, body: { code: 'rate_limited', message: 'Too many requests' } })

  const ideas = await openIdeas(page)
  await ideas.getByRole('button', { name: 'Get AI ideas' }).click()
  await expect(ideas.getByRole('status').filter({ hasText: 'Too many searches. Try again in a minute.' })).toBeVisible()
  await expect(ideas.getByRole('link', { name: 'Open link' })).toHaveCount(0)
})

test('empty ideas show the empty state', async ({ page, api }) => {
  backend(api)
  await blockTiles(page)
  api.mock('GET', HINTS, { body: { anchor: hints.anchor, options: [], links: [] } })

  const ideas = await openIdeas(page)
  await expect(ideas.getByRole('status')).toHaveText('No ideas for this day yet.')
  await expect(ideas.getByRole('button', { name: /as stop$/ })).toHaveCount(0)
})

test('going offline replaces the ideas with the offline hint', async ({ page, context, api }) => {
  backend(api)
  await blockTiles(page)
  api.mock('GET', HINTS, { body: hints })

  const ideas = await openIdeas(page)
  await expect(ideas.getByText('Hostel Lisbon Central')).toBeVisible()
  await context.setOffline(true)
  await expect(ideas.getByRole('status')).toHaveText('Ideas need a connection.')
  await expect(ideas.getByText('Hostel Lisbon Central')).toHaveCount(0)
  await context.setOffline(false)
})

test('opening the ideas while offline shows the offline hint and sends no request', async ({ page, context, api }) => {
  backend(api)
  await blockTiles(page)
  // Counted at the page, so a request that fails offline still counts (a route handler would not see it).
  const requests: string[] = []
  page.on('request', (r) => {
    if (r.url().includes('/api/') && r.url().includes('/hints')) requests.push(r.url())
  })
  api.mock('GET', HINTS, { body: hints })

  // The section mounts with the day (also while the menu is closed); here that happens offline, with no
  // cached answer, so it would fetch now if it ignored the offline state.
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  const day1 = sheet.getByRole('button', { name: 'Day 1', exact: true })
  await expect(day1).toBeVisible()
  await context.setOffline(true)
  await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false)
  await day1.click()
  await sheet.getByRole('button', { name: 'More for this day' }).click()
  const ideas = page.getByRole('region', { name: 'Budget ideas' })
  await expect(ideas.getByRole('status')).toHaveText('Ideas need a connection.')
  await expect(ideas.getByText('Hostel Lisbon Central')).toHaveCount(0)
  expect(requests).toEqual([])
  await context.setOffline(false)
})
