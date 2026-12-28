import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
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

const museum = {
  id: 'poi-museum',
  name: 'Gulbenkian',
  longitude: -9.15,
  latitude: 38.74,
  address: null,
  country_code: 'PT',
  timezone: 'Europe/Lisbon',
  category: 'museum',
  opening_hours: 'Tu-Su 10:00-18:00',
  details: {},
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

test('explore nearby in a city trip and add a museum as a stop', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-s1', 'Alfama', -9.13, 38.71)
  server.addPlace('poi-museum', 'Gulbenkian', -9.15, 38.74) // upserted by the real server on search
  server.addStop('s1', 'd1', 0, 'p-s1')
  serveSync(api, server)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
  let nearbyUrl = ''
  await page.route('**/api/places/nearby*', (route) => {
    nearbyUrl = route.request().url()
    return route.fulfill({ json: [museum] })
  })

  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await expect(sheet.getByRole('heading', { name: 'Explore nearby' })).toBeVisible()
  await expect(sheet.getByRole('button', { name: 'Campsites' })).toHaveCount(0)

  await sheet.getByRole('button', { name: 'Museums' }).click()
  await expect(sheet.getByRole('button', { name: 'Add Gulbenkian as stop' })).toBeVisible()
  expect(nearbyUrl).toContain('category=museum')
  expect(nearbyUrl).toContain('radius_km=1.5')
  expect(decodeURIComponent(nearbyUrl)).toContain('near=-9.13,38.71')

  await sheet.getByRole('button', { name: 'Add Gulbenkian as stop' }).click()
  await expect(sheet.getByRole('status').filter({ hasText: 'Added' })).toHaveText('Added Gulbenkian.')
  await expect(sheet.getByRole('button', { name: 'Remove Gulbenkian' })).toBeVisible()
  await expect.poll(() => server.liveStops('d1').map((s) => s.kind)).toEqual(['sight', 'sight'])
})

test('a neighbourhood stay searches the city, and a day-trip sight is found further away', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addPlace('p-stay', 'Alfama', -9.13, 38.712)
  Object.assign(server.places[0], { bbox: [-9.133, 38.709, -9.127, 38.715] })
  server.addStay('st1', TRIP_ID, 0, 'p-stay', 1)
  server.addDay('d1', TRIP_ID, 0, 'st1')
  serveSync(api, server)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
  const palace = { ...museum, id: 'p-pena', name: 'Pena Palace', address: 'Sintra', longitude: -9.39, latitude: 38.787 }
  const boxes: (string | null)[] = []
  await page.route('**/api/places/search*', (route) => {
    const bbox = new URL(route.request().url()).searchParams.get('bbox')
    boxes.push(bbox)
    return route.fulfill({ json: bbox ? [] : [palace] })
  })

  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await sheet.getByRole('searchbox', { name: 'Search places' }).fill('Pena Palace')

  await expect(sheet.getByRole('button', { name: 'Add Pena Palace', exact: true })).toContainText('Further away · Sintra')
  await expect(sheet.getByText('Nothing found in this area. Showing results from further away.')).toBeVisible()
  const [west, south, east, north] = boxes[0]!.split(',').map(Number)
  expect(east - west).toBeGreaterThan(0.2)
  expect(north - south).toBeGreaterThan(0.17)
  expect(boxes.at(-1)).toBeNull()
})
