import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { pinClock } from './fixtures/clock'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID,
  title: 'Lisbon weekend',
  start_date: null,
  end_date: null,
  travel_style: 'city_trip',
  vehicle_profile: null,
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

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({
          json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 },
        })
      : route.fulfill({ status: 200, body: '' }),
  )
}

test('a city-trip day shows the walking time and a take-transit link between two stops', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-s1', 'Alfama', -9.13, 38.71)
  server.addPlace('p-s2', 'Belem', -9.2, 38.69)
  server.addStop('s1', 'd1', 0, 'p-s1')
  server.addStop('s2', 'd1', 1, 'p-s2')
  serveSync(api, server)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))

  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  const link = sheet.getByRole('link', { name: 'Take transit to Belem' })
  await expect(link).toBeVisible()
  await expect(link).toHaveAttribute(
    'href',
    'https://www.google.com/maps/dir/?api=1&origin=38.71%2C-9.13&destination=38.69%2C-9.2&travelmode=transit',
  )
  await expect(link).toHaveAttribute('target', '_blank')
  await expect(sheet.getByTestId('leg-connector')).toHaveCount(1)
})

test('a city-trip leg opens a transit plan with lines and the attribution', async ({ page, api }) => {
  await pinClock(page, NOW) // before the trip (2026-11-25), so the trip page opens the plan
  api.signedIn()
  await blockTiles(page)
  api.mock('GET', '/api/auth/config', {
    body: { dev_login: false, transit_plans: true, transit_sources_url: 'https://transitous.org/sources' },
  })
  const requested: string[] = []
  api.mock('GET', `/api/trips/${TRIP_ID}/transit`, {
    respond: (request) => {
      requested.push(new URL(request.url()).searchParams.get('at') ?? '')
      return {
        status: 'ok',
        departure: '2026-11-25T09:05:00+00:00',
        arrival: '2026-11-25T09:40:00+00:00',
        duration_s: 2100,
        transfers: 0,
        sources_url: 'https://transitous.org/sources',
        parts: [
          { mode: 'walk', from_name: 'Alfama', to_name: 'Rua da Alfandega', departure: '2026-11-25T09:05:00+00:00', arrival: '2026-11-25T09:10:00+00:00', duration_s: 300, distance_m: 380 },
          { mode: 'transit', from_name: 'Rua da Alfandega', to_name: 'Belem', departure: '2026-11-25T09:12:00+00:00', arrival: '2026-11-25T09:40:00+00:00', duration_s: 1680, line_short_name: '15E', line_name: null, transit_mode: 'tram', headsign: 'Algés' },
        ],
      }
    },
  })
  const server = new FakeSyncServer({ trip: { ...trip, start_date: '2026-11-25', end_date: '2026-11-25' }, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-s1', 'Alfama', -9.13, 38.71)
  server.addPlace('p-s2', 'Belem', -9.2, 38.69)
  server.addStop('s1', 'd1', 0, 'p-s1')
  server.addStop('s2', 'd1', 1, 'p-s2')
  serveSync(api, server)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))

  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await sheet.getByRole('button', { name: 'Transit plan to Belem' }).click()
  expect(requested).toHaveLength(0)
  await sheet.getByRole('button', { name: 'Load plan' }).click()
  await expect(sheet.getByTestId('transit-summary')).toContainText('35 min')
  await expect(sheet.getByTestId('transit-part')).toHaveCount(2)
  await expect(sheet.getByTestId('transit-part').nth(1)).toContainText('Tram 15E')
  await expect(sheet.getByTestId('transit-part').nth(1)).toContainText('Algés')
  await expect(sheet.getByRole('link', { name: 'Transit data: Transitous' })).toHaveAttribute('href', 'https://transitous.org/sources')
  await expect(sheet.getByRole('link', { name: '© OpenStreetMap contributors' })).toBeVisible()
  expect(requested[0]).toMatch(/^2026-11-25T09:00:00[+-]\d{2}:\d{2}$/)
})

const okPlan = {
  status: 'ok',
  departure: '2026-11-25T09:05:00+00:00',
  arrival: '2026-11-25T09:40:00+00:00',
  duration_s: 2100,
  transfers: 0,
  sources_url: 'https://transitous.org/sources',
  parts: [
    { mode: 'transit', from_name: 'Alfama', to_name: 'Belem', departure: '2026-11-25T09:05:00+00:00', arrival: '2026-11-25T09:40:00+00:00', duration_s: 2100, line_short_name: '15E', line_name: null, transit_mode: 'tram', headsign: 'Algés' },
  ],
}

async function openTransitDay(page: Page, api: Parameters<typeof serveSync>[0], transitPlans: boolean) {
  await pinClock(page, NOW)
  api.signedIn()
  await blockTiles(page)
  api.mock('GET', '/api/auth/config', {
    body: { dev_login: false, transit_plans: transitPlans, transit_sources_url: 'https://transitous.org/sources' },
  })
  const server = new FakeSyncServer({ trip: { ...trip, start_date: '2026-11-25', end_date: '2026-11-25' }, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-s1', 'Alfama', -9.13, 38.71)
  server.addPlace('p-s2', 'Belem', -9.2, 38.69)
  server.addStop('s1', 'd1', 0, 'p-s1')
  server.addStop('s2', 'd1', 1, 'p-s2')
  serveSync(api, server)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  return sheet
}

test('the transit plan button is hidden when the server has transit plans off, the deep link stays', async ({ page, api }) => {
  const sheet = await openTransitDay(page, api, false)
  await expect(sheet.getByRole('link', { name: 'Take transit to Belem' })).toBeVisible()
  await expect(sheet.getByRole('button', { name: 'Transit plan to Belem' })).toHaveCount(0)
})

test('a 429 on the transit plan shows the try-again text', async ({ page, api }) => {
  api.mock('GET', `/api/trips/${TRIP_ID}/transit`, {
    status: 429,
    body: { code: 'rate_limited', message: 'Too many requests' },
  })
  const sheet = await openTransitDay(page, api, true)
  await sheet.getByRole('button', { name: 'Transit plan to Belem' }).click()
  await sheet.getByRole('button', { name: 'Load plan' }).click()
  await expect(sheet.getByRole('alert')).toHaveText('Try again in a minute.')
  await expect(sheet.getByTestId('transit-summary')).toHaveCount(0)
})

test('loading the transit plan again after a 429 shows the plan and clears the error', async ({ page, api }) => {
  let calls = 0
  api.mock('GET', `/api/trips/${TRIP_ID}/transit`, {
    respond: () => {
      calls += 1
      return okPlan
    },
  })
  // The fixture fixes one status per mock, so the first answer is a 429 at the network level.
  let limited = true
  await page.route(`**/api/trips/${TRIP_ID}/transit?*`, (route) =>
    limited
      ? route.fulfill({ status: 429, json: { code: 'rate_limited', message: 'Too many requests' } })
      : route.fallback(),
  )
  const sheet = await openTransitDay(page, api, true)
  await sheet.getByRole('button', { name: 'Transit plan to Belem' }).click()
  await sheet.getByRole('button', { name: 'Load plan' }).click()
  await expect(sheet.getByRole('alert')).toHaveText('Try again in a minute.')

  limited = false
  await sheet.getByRole('button', { name: 'Load plan' }).click()
  await expect(sheet.getByTestId('transit-summary')).toContainText('35 min')
  await expect(sheet.getByRole('alert')).toHaveCount(0)
  expect(calls).toBe(1)
})

test('a saved transit plan stays readable offline, flagged as saved, while loading is disabled', async ({ page, context, api }) => {
  api.mock('GET', `/api/trips/${TRIP_ID}/transit`, { body: okPlan })
  const sheet = await openTransitDay(page, api, true)
  await sheet.getByRole('button', { name: 'Transit plan to Belem' }).click()
  await sheet.getByRole('button', { name: 'Load plan' }).click()
  await expect(sheet.getByTestId('transit-summary')).toContainText('35 min')
  await expect(sheet.getByTestId('transit-saved')).toHaveCount(0)

  // Reload: the plan comes from the device copy only, then the connection drops.
  await page.reload()
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await sheet.getByRole('button', { name: 'Transit plan to Belem' }).click()
  await expect(sheet.getByTestId('transit-saved')).toContainText('Saved plan, may be outdated.')
  await expect(sheet.getByTestId('transit-summary')).toContainText('35 min')

  await context.setOffline(true)
  await expect(sheet.getByTestId('leg-connector').getByText('Needs a connection')).toBeVisible()
  await expect(sheet.getByRole('button', { name: 'Load plan' })).toBeDisabled()
  await expect(sheet.getByTestId('transit-saved')).toBeVisible()
  await expect(sheet.getByTestId('transit-summary')).toContainText('35 min')
  await context.setOffline(false)
})

async function openDayWith(page: Page, api: Parameters<typeof serveSync>[0], overrides: Record<string, unknown>) {
  await pinClock(page, NOW)
  api.signedIn()
  await blockTiles(page)
  api.mock('GET', '/api/auth/config', {
    body: { dev_login: false, transit_plans: true, transit_sources_url: 'https://transitous.org/sources' },
  })
  const role = (overrides.role as string | undefined) ?? 'owner'
  const server = new FakeSyncServer({
    trip: { ...trip, start_date: '2026-11-25', end_date: '2026-11-25', ...overrides },
    role,
  })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-s1', 'Alfama', -9.13, 38.71)
  server.addPlace('p-s2', 'Belem', -9.2, 38.69)
  server.addStop('s1', 'd1', 0, 'p-s1')
  server.addStop('s2', 'd1', 1, 'p-s2')
  serveSync(api, server)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  return sheet
}

test('a viewer on a city trip reads the transit link and plan but gets no edit controls', async ({ page, api }) => {
  api.mock('GET', `/api/trips/${TRIP_ID}/transit`, { body: okPlan })
  const sheet = await openDayWith(page, api, { role: 'viewer' })
  await expect(sheet.getByRole('link', { name: 'Take transit to Belem' })).toBeVisible()
  await sheet.getByRole('button', { name: 'Transit plan to Belem' }).click()
  await sheet.getByRole('button', { name: 'Load plan' }).click()
  await expect(sheet.getByTestId('transit-summary')).toContainText('35 min')
  // Nothing in the day offers a write to a viewer.
  await expect(sheet.getByRole('button', { name: /^(Add|Remove|Delete|Optimise)/ })).toHaveCount(0)
})

test('a road-trip day has no take-transit link and no transit plan between stops', async ({ page, api }) => {
  const sheet = await openDayWith(page, api, { travel_style: 'road_trip', vehicle_profile: 'car' })
  await expect(sheet.getByText('Belem').first()).toBeVisible()
  await expect(sheet.getByRole('link', { name: /^Take transit/ })).toHaveCount(0)
  await expect(sheet.getByRole('button', { name: /^Transit plan/ })).toHaveCount(0)
  await expect(sheet.getByTestId('leg-connector')).toHaveCount(0)
})
