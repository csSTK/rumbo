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
  await page.getByRole('button', { name: 'Day 2', exact: true }).click()
  await expect(page.getByRole('img', { name: 'Lisbon' })).toHaveCount(0)
  await expect(page.getByRole('img', { name: 'Faro' })).toHaveAttribute('data-destination', '')
})

test('create a trip without a place: it opens as New trip', async ({ page, api }) => {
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

  await page.getByRole('button', { name: 'Plan a new trip' }).click()
  const dialog = page.getByRole('dialog', { name: 'Where to?' })
  await dialog.getByLabel('From', { exact: true }).fill('2027-06-01')
  await dialog.getByLabel('To', { exact: true }).fill('2027-06-07')
  await dialog.getByRole('button', { name: 'Create trip' }).click()

  await expect(page.getByRole('heading', { level: 1, name: 'New trip' })).toBeVisible()
  await expect(dialog).toBeHidden()
  await expect.poll(() => server.pushes.flat().map((c) => c.table)).toContain('trips')
  expect(server.pushes.flat().map((c) => c.table)).not.toContain('stops')
})

test('create a city trip: labelled City trip', async ({ page, api }) => {
  api.signedIn()
  const server = new FakeSyncServer({ trip: { ...trip, id: '22222222-2222-4222-8222-222222222222' } })
  server.trips = []
  server.memberships = []
  serveSync(api, server)
  await page.route(/\/api\/trips\/[0-9a-f-]{36}\/feasibility$/, (route) => route.fulfill({ json: [] }))
  await blockTiles(page)

  await page.goto('/')
  await page.getByRole('button', { name: 'Plan a new trip' }).click()
  const dialog = page.getByRole('dialog', { name: 'Where to?' })
  await dialog.getByRole('radio', { name: 'City trip' }).click({ force: true })
  await dialog.getByRole('button', { name: 'Create trip' }).click()

  await expect.poll(() => server.pushes.flat().map((c) => c.table)).toContain('trips')
  await page.goto('/')
  await expect(page.getByRole('link', { name: /New trip/ })).toContainText('City trip')
})

test.describe('phone trip header', () => {
  test.use({ viewport: { width: 390, height: 844 } })

  test('is a slim bar with one menu and leaves the map visible on the Map tab', async ({ page, api }) => {
    api.signedIn()
    await blockTiles(page)
    serveSync(api, seedServer())
    api.mock('GET', `/api/trips/${trip.id}/feasibility`, { body: [] })
    await page.goto(`/trips/${trip.id}`)
    const header = page.locator('.trip-page__header')
    await expect(page.getByRole('heading', { name: 'Lofoten' })).toBeVisible()
    expect((await header.boundingBox())!.height).toBeLessThan(120)
    await expect(page.getByRole('link', { name: 'Members' })).toHaveCount(0)

    await page.getByRole('button', { name: 'More' }).click()
    for (const name of ['Today', 'Edit trip', 'Share', 'Members', 'Packing list', 'Wishlist', 'Trip story', 'Delete trip']) {
      await expect(page.getByRole('menuitem', { name })).toBeVisible()
    }
    await page.keyboard.press('Escape')

    await page.getByRole('navigation', { name: 'Trip' }).getByRole('button', { name: 'Map' }).click()
    const sheet = page.getByRole('region', { name: 'Day plan' })
    await expect(sheet).toHaveAttribute('data-snap', 'peek')
    const [h, s] = await Promise.all([header.boundingBox(), sheet.boundingBox()])
    const mapArea = s!.y - (h!.y + h!.height)
    expect(mapArea).toBeGreaterThan(300)
  })
})
