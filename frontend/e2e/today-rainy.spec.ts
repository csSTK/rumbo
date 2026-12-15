import { type ApiMock, expect, test } from './fixtures/api'
import { pinClock } from './fixtures/clock'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'
import { blockTiles, withoutWebGL } from './fixtures/tiles'

test.use({ timezoneId: 'Europe/Lisbon' })

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: TRIP_ID, title: 'Lisbon', start_date: '2027-07-12', end_date: '2027-07-14', travel_style: 'city_trip',
  vehicle_profile: null, max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW,
}
const place = (id: string, name: string, category: string) => ({
  id, name, longitude: -9.09, latitude: 38.76, address: null, country_code: 'PT', timezone: 'Europe/Lisbon', category, bbox: null,
})

function backend(api: ApiMock, role: 'owner' | 'viewer') {
  const server = new FakeSyncServer({ trip: { ...trip, role }, role })
  server.addDay('d1', TRIP_ID, 0)
  server.addDay('d2', TRIP_ID, 1)
  server.addPlace('p-s1', 'Alfama', -9.13, 38.71)
  server.addPlace('p-oc', 'Oceanario', -9.09, 38.76)
  server.addPlace('p-park', 'Jardim da Estrela', -9.16, 38.71)
  server.places.find((p) => p.id === 'p-park')!.category = 'park'
  server.addStop('s1', 'd2', 0, 'p-s1', { planned_arrival: '09:30:00' })
  server.addStop('s-park', 'd2', 1, 'p-park', { kind: 'sight', planned_arrival: '11:00:00' })
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('POST', `/api/trips/${TRIP_ID}/legs/recompute`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/days/d2/schedule`, { status: 404, body: { code: 'not_found', message: 'x' } })
  api.mock('GET', '/api/auth/me', { body: { id: 'u1', email: 'ada@example.com', display_name: '', home_currency: 'EUR', locale: 'en', theme: 'system' } })
  api.mock('GET', '/api/documents', { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/weather`, {
    body: [{
      day_id: 'd1', date: '2027-07-12', weather_code: 63, temp_max: 17, temp_min: 12, precipitation_mm: 9,
      precipitation_probability: 90, wind_gusts_kmh: 30, location_name: 'Lisbon',
    }, {
      day_id: 'd2', date: '2027-07-13', weather_code: 63, temp_max: 17, temp_min: 12, precipitation_mm: 9,
      precipitation_probability: 90, wind_gusts_kmh: 30, location_name: 'Lisbon',
    }],
  })
  const ideas = {
    body: {
      anchor: { name: 'Alfama', longitude: -9.13, latitude: 38.71 },
      radius_m: 5000,
      ideas: [
        { place: place('p-oc', 'Oceanario', 'aquarium'), category: 'aquarium', distance_m: 4200, open_today: 'open', opening_hours: 'Mo-Su 10:00-20:00' },
        { place: place('p-cafe', 'Cafe Azul', 'cafe'), category: 'cafe', distance_m: 600, open_today: 'unknown', opening_hours: null },
      ],
    },
  }
  api.mock('GET', `/api/trips/${TRIP_ID}/days/d2/indoor-ideas`, ideas)
  api.mock('GET', `/api/trips/${TRIP_ID}/days/d1/indoor-ideas`, ideas)
  return server
}

test('on a rainy day an editor adds an indoor idea to this day and the stop appears', async ({ page, api }) => {
  api.signedIn()
  backend(api, 'owner')
  await blockTiles(page)
  await withoutWebGL(page)
  await pinClock(page, '2027-07-13T08:00:00Z') // Lisbon 09:00, day 2
  await page.goto(`/trips/${TRIP_ID}/today`)
  const card = page.getByRole('region', { name: 'Rainy day? Indoor ideas' })
  await expect(card).toBeVisible()
  await expect(card.getByText('Aquarium · 4.2 km · Mo-Su 10:00-20:00')).toBeVisible()
  await expect(card.getByText('Cafe · 0.6 km · Hours unknown')).toBeVisible()

  await card.getByRole('button', { name: 'Add Oceanario to this day' }).click()
  await expect(card.getByRole('button', { name: 'Oceanario is added' })).toBeDisabled()
  const stops = page.getByRole('list', { name: "Today's stops" }).getByRole('listitem')
  await expect(stops).toHaveCount(3)
  await expect(stops.nth(2)).toContainText('Oceanario')
})

test('a viewer sees the indoor ideas but no add button', async ({ page, api }) => {
  api.signedIn()
  backend(api, 'viewer')
  await blockTiles(page)
  await withoutWebGL(page)
  await pinClock(page, '2027-07-13T08:00:00Z')
  await page.goto(`/trips/${TRIP_ID}/today`)
  const card = page.getByRole('region', { name: 'Rainy day? Indoor ideas' })
  await expect(card.getByText('Oceanario')).toBeVisible()
  await expect(card.getByRole('button', { name: /^Add .* to this day$/ })).toHaveCount(0)
})

test('an outdoor stop of a rainy day shows the Outdoor hint in Today', async ({ page, api }) => {
  api.signedIn()
  backend(api, 'owner')
  await blockTiles(page)
  await withoutWebGL(page)
  await pinClock(page, '2027-07-13T08:00:00Z')
  await page.goto(`/trips/${TRIP_ID}/today`)
  const stops = page.getByRole('list', { name: "Today's stops" }).getByRole('listitem')
  await expect(stops.filter({ hasText: 'Jardim da Estrela' }).getByRole('img', { name: 'Outdoor stop, rain expected' })).toBeVisible()
  await expect(stops.filter({ hasText: 'Alfama' }).getByRole('img', { name: 'Outdoor stop, rain expected' })).toHaveCount(0)
})

test('the day before the trip Today offers indoor ideas for Day 1', async ({ page, api }) => {
  api.signedIn()
  backend(api, 'owner')
  await blockTiles(page)
  await withoutWebGL(page)
  await pinClock(page, '2027-07-11T08:00:00Z') // the day before the start
  await page.goto(`/trips/${TRIP_ID}/today`)
  const card = page.getByRole('region', { name: 'Rainy day? Indoor ideas' })
  await expect(card.getByText('Oceanario')).toBeVisible()
  await expect(card.getByRole('button', { name: 'Add Oceanario to this day' })).toBeVisible()
})

test('offline, the device copy shows as maybe outdated and no ideas request is made', async ({ page, api }) => {
  test.setTimeout(60_000) // a reload on a cold dev server
  api.signedIn()
  backend(api, 'owner')
  await blockTiles(page)
  await withoutWebGL(page)
  await pinClock(page, '2027-07-13T08:00:00Z')
  await page.goto(`/trips/${TRIP_ID}/today`)
  const card = page.getByRole('region', { name: 'Rainy day? Indoor ideas' })
  await expect(card.getByText('Oceanario')).toBeVisible() // fetched online: the copy is now on the device
  await expect(card.getByText(/May be outdated/)).toHaveCount(0)

  // Reload as an offline device: the page still loads from the dev server, but the app reads navigator.onLine as false.
  await page.addInitScript(() => Object.defineProperty(Navigator.prototype, 'onLine', { get: () => false, configurable: true }))
  const requests: string[] = []
  page.on('request', (r) => {
    if (r.url().includes('indoor-ideas')) requests.push(r.url())
  })
  await page.reload()
  await expect(card.getByText('Oceanario')).toBeVisible()
  await expect(card.getByText(/May be outdated/)).toBeVisible()
  expect(requests).toEqual([])
})
