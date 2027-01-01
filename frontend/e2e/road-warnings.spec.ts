import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

function makeTrip(style: 'road_trip' | 'city_trip') {
  return {
    id: TRIP_ID, title: 'Roads', start_date: null, end_date: null, travel_style: style,
    vehicle_profile: style === 'road_trip' ? 'camper' : null, max_drive_minutes_per_day: null, ev_range_km: null,
    daily_budget_minor: null, daily_budget_currency: null, cover_image_url: null,
    version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
  }
}

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 } })
      : route.fulfill({ status: 200, body: '' }),
  )
}

function backend(api: Parameters<Parameters<typeof test>[2]>[0]['api'], style: 'road_trip' | 'city_trip', tripExtra: Record<string, unknown> = {}) {
  const server = new FakeSyncServer({ trip: { ...makeTrip(style), ...tripExtra }, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p1', 'Porto', -8.61, 41.15)
  server.addPlace('p2', 'Lisbon', -9.14, 38.72)
  server.addStop('s1', 'd1', 0, 'p1')
  server.addStop('s2', 'd1', 1, 'p2')
  if (tripExtra.origin_place_id) server.addPlace(tripExtra.origin_place_id as string, 'Hamburg', 10, 53.55)
  serveSync(api, server)
  return server
}

const unpaved = { severity: 'warning', day_id: 'd1', stop_id: null, code: 'unpaved_road', message: 'Day 1: the leg from Porto to Lisbon has 2.4 km of unpaved road.', params: { day: 1, from: 'Porto', to: 'Lisbon', km: 2.4 } }
const ferry = { severity: 'warning', day_id: 'd1', stop_id: null, code: 'ferry_on_leg', message: 'Day 1: the leg from Porto to Lisbon uses a ferry. Book it in time.', params: { day: 1, from: 'Porto', to: 'Lisbon' } }

test('a road-trip day shows unpaved and ferry badges on the driving leg and both warnings', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = backend(api, 'road_trip')
  server.legs[0].unpaved_m = 2400
  server.legs[0].has_ferry = true
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [unpaved, ferry] })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Day 1', exact: true }).click()

  const leg = page.getByTestId('drive-leg')
  await expect(leg).toHaveCount(1)
  await expect(leg.getByRole('img', { name: '2.4 km unpaved road' })).toBeVisible()
  await expect(leg.getByRole('img', { name: 'Ferry on this leg' })).toBeVisible()
  await expect(page.getByRole('button', { name: `Warning: ${unpaved.message}` })).toBeVisible()
  await expect(page.getByRole('button', { name: `Warning: ${ferry.message}` })).toBeVisible()
})

test('a road-trip leg without unpaved or ferry facts shows no badges', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = backend(api, 'road_trip')
  server.legs[0].unpaved_m = 800
  server.legs[0].has_ferry = false
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Day 1', exact: true }).click()
  await expect(page.getByTestId('drive-leg')).toHaveCount(1)
  await expect(page.getByTestId('leg-badge')).toHaveCount(0)
})

test('a city-trip day shows neither badges nor road warnings', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = backend(api, 'city_trip')
  server.legs[0].unpaved_m = 2400
  server.legs[0].has_ferry = true
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [unpaved, ferry] })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Day 1', exact: true }).click()
  await expect(page.getByTestId('leg-connector')).toHaveCount(1)
  await expect(page.getByTestId('drive-leg')).toHaveCount(0)
  await expect(page.getByTestId('leg-badge')).toHaveCount(0)
  await expect(page.getByText(/unpaved/)).toHaveCount(0)
  await expect(page.getByText(/uses a ferry/)).toHaveCount(0)
})

test('a road trip with an origin shows unpaved and ferry badges on the Start and Back rows', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = backend(api, 'road_trip', { origin_place_id: 'p0' })
  const origin = { version: 1, trip_id: TRIP_ID, mode: 'drive', distance_m: 90000, duration_s: 3600, geometry: null, toll_countries: [], low_emission_zones: null, computed_at: NOW, created_at: NOW, updated_at: NOW, deleted_at: null }
  server.legs.push({ ...origin, id: 'origin-start', from_stop_id: null, to_stop_id: 's1', origin_end: 'start', unpaved_m: 2400, has_ferry: false })
  server.legs.push({ ...origin, id: 'origin-end', from_stop_id: 's2', to_stop_id: null, origin_end: 'end', unpaved_m: null, has_ferry: true })
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })

  await page.goto(`/trips/${TRIP_ID}`)
  await expect(page.getByRole('button', { name: 'Day 1', exact: true })).toBeVisible({ timeout: 30000 })
  const start = page.getByRole('group', { name: 'Start: Hamburg' })
  const back = page.getByRole('group', { name: 'Back to Hamburg' })
  await expect(start.getByRole('img', { name: '2.4 km unpaved road' })).toBeVisible()
  await expect(start.getByRole('img', { name: 'Ferry on this leg' })).toHaveCount(0)
  await expect(back.getByRole('img', { name: 'Ferry on this leg' })).toBeVisible()
  await expect(back.getByTestId('leg-badge')).toHaveCount(1)
})
