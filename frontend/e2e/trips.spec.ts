import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const trip = {
  id: '11111111-1111-4111-8111-111111111111',
  title: 'Lofoten',
  start_date: '2027-06-01',
  end_date: '2027-06-07',
  travel_style: 'road_trip',
  vehicle_profile: 'camper',
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: 4500,
  daily_budget_currency: 'EUR',
  cover_image_url: null,
  version: 1,
  created_at: '2026-11-09T10:00:00Z',
  updated_at: '2026-11-09T10:00:00Z',
  role: 'owner',
}

const TILEJSON = {
  tilejson: '3.0.0',
  tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'],
  minzoom: 0,
  maxzoom: 14,
}

/** Keep tests offline: tile hosts answer with an empty TileJSON / empty tiles. */
async function blockTiles(page: import('@playwright/test').Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: TILEJSON })
      : route.fulfill({ status: 200, body: '' }),
  )
}

function seedServer() {
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', trip.id, 0)
  server.addDay('d2', trip.id, 1)
  const places: [string, string, number, number][] = [
    ['s1', 'Lisbon', -9.14, 38.72],
    ['s2', 'Sintra', -9.38, 38.8],
    ['s3', 'Faro', -7.93, 37.02],
  ]
  for (const [id, name, lng, lat] of places) server.addPlace(`p-${id}`, name, lng, lat)
  server.addStop('s1', 'd1', 0, 'p-s1')
  server.addStop('s2', 'd1', 1, 'p-s2')
  server.addStop('s3', 'd2', 0, 'p-s3')
  return server
}

test('trip map shows markers for the selected day', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  serveSync(api, seedServer())
  api.mock('GET', `/api/trips/${trip.id}/feasibility`, { body: [] })
  await page.goto(`/trips/${trip.id}`)
  await expect(page.getByRole('img', { name: 'Lisbon' })).toBeVisible()
  await expect(page.getByRole('img', { name: 'Faro' })).toBeVisible()
  await page.getByRole('button', { name: 'Day 2' }).click()
  await expect(page.getByRole('img', { name: 'Lisbon' })).toHaveCount(0)
  await expect(page.getByRole('img', { name: 'Faro' })).toHaveAttribute('data-destination', '')
})

test('create a trip, see it in the list and open it', async ({ page, api }) => {
  api.signedIn()
  const server = new FakeSyncServer({ trip: { ...trip, id: '22222222-2222-4222-8222-222222222222' } })
  server.trips = []
  server.memberships = []
  serveSync(api, server)
  await page.route(/\/api\/trips\/[0-9a-f-]{36}\/feasibility$/, (route) => route.fulfill({ json: [] }))
  await blockTiles(page)

  await page.goto('/')
  await expect(page.getByText('No trips yet')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Settings' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()

  await page.getByRole('button', { name: 'New trip' }).click()
  const dialog = page.getByRole('dialog', { name: 'New trip' })
  await dialog.getByLabel('Title').fill('Lofoten')
  await dialog.getByLabel('Start date').fill('2027-06-01')
  await dialog.getByLabel('End date').fill('2027-06-07')
  await dialog.getByLabel('Daily budget').fill('45')
  await dialog.getByRole('button', { name: 'Create trip' }).click()

  const card = page.getByRole('link', { name: /Lofoten/ })
  await expect(card).toBeVisible()
  await expect(dialog).toBeHidden()
  await expect.poll(() => server.pushes.flat().map((c) => c.table)).toContain('trips')
  await card.click()
  await expect(page.getByRole('heading', { level: 1, name: 'Lofoten' })).toBeVisible()
})

test('create a city trip: no vehicle field, labelled City trip', async ({ page, api }) => {
  api.signedIn()
  const server = new FakeSyncServer({ trip: { ...trip, id: '22222222-2222-4222-8222-222222222222' } })
  server.trips = []
  server.memberships = []
  serveSync(api, server)

  await page.goto('/')
  await page.getByRole('button', { name: 'New trip' }).click()
  const dialog = page.getByRole('dialog', { name: 'New trip' })
  await dialog.getByLabel('Title').fill('Lisbon weekend')
  await expect(dialog.getByLabel('Vehicle')).toBeVisible()
  await dialog.getByRole('radio', { name: 'City trip' }).click({ force: true })
  await expect(dialog.getByLabel('Vehicle')).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Create trip' }).click()

  const card = page.getByRole('link', { name: /Lisbon weekend/ })
  await expect(card).toContainText('City trip')
  await expect.poll(() => server.pushes.flat().map((c) => c.table)).toContain('trips')
})
