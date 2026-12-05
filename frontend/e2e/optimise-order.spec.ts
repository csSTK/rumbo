import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID,
  title: 'Portugal',
  start_date: null,
  end_date: null,
  travel_style: 'road_trip',
  vehicle_profile: 'car',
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

const TILEJSON = {
  tilejson: '3.0.0',
  tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'],
  minzoom: 0,
  maxzoom: 14,
}

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet') ? route.fulfill({ json: TILEJSON }) : route.fulfill({ status: 200, body: '' }),
  )
}

// Lisbon, Porto, Sintra: Sintra is next to Lisbon, so Lisbon, Sintra, Porto is the shorter order.
function fakeBackend(api: Parameters<typeof serveSync>[0]) {
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-lisbon', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-porto', 'Porto', -8.61, 41.15)
  server.addPlace('p-sintra', 'Sintra', -9.38, 38.8)
  server.addStop('s1', 'd1', 0, 'p-lisbon')
  server.addStop('s2', 'd1', 1, 'p-porto')
  server.addStop('s3', 'd1', 2, 'p-sintra')
  serveSync(api, server)
  return server
}

test('optimise the stop order of a day from a preview and apply it', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = fakeBackend(api)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
  api.mock('POST', `/api/trips/${TRIP_ID}/days/d1/travel-matrix`, {
    status: 503,
    body: { code: 'routing_unavailable', message: 'Routing is unavailable.' },
  })
  await page.goto(`/trips/${TRIP_ID}`)

  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await sheet.getByRole('button', { name: 'More for this day' }).click()
  await sheet.getByRole('button', { name: 'Optimise order' }).click()

  const dialog = page.getByRole('dialog', { name: 'Optimise stop order' })
  await expect(dialog.getByText('Basis: straight-line distance')).toBeVisible()
  await expect(dialog.getByRole('list', { name: 'Proposed order' }).getByRole('listitem')).toHaveText([/Lisbon/, /Sintra/, /Porto/])
  await expect(dialog.getByRole('alert')).toHaveCount(0)

  await dialog.getByRole('button', { name: 'Apply' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(sheet.getByRole('button', { name: /^Details for / })).toHaveText([/Lisbon/, /Sintra/, /Porto/])
  await expect.poll(() => server.liveStops('d1').map((s) => s.id)).toEqual(['s1', 's3', 's2'])
})

test('cancel leaves the order as it is', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = fakeBackend(api)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
  api.mock('POST', `/api/trips/${TRIP_ID}/days/d1/travel-matrix`, { status: 503, body: { code: 'routing_unavailable', message: 'x' } })
  await page.goto(`/trips/${TRIP_ID}`)

  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await sheet.getByRole('button', { name: 'More for this day' }).click()
  await sheet.getByRole('button', { name: 'Optimise order' }).click()
  await page.getByRole('dialog', { name: 'Optimise stop order' }).getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(server.liveStops('d1').map((s) => s.id)).toEqual(['s1', 's2', 's3'])
})
