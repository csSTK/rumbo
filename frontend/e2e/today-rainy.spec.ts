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
  server.addStop('s1', 'd2', 0, 'p-s1', { planned_arrival: '09:30:00' })
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('POST', `/api/trips/${TRIP_ID}/legs/recompute`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/days/d2/schedule`, { status: 404, body: { code: 'not_found', message: 'x' } })
  api.mock('GET', '/api/auth/me', { body: { id: 'u1', email: 'ada@example.com', display_name: '', home_currency: 'EUR', locale: 'en', theme: 'system' } })
  api.mock('GET', '/api/documents', { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/weather`, {
    body: [{
      day_id: 'd2', date: '2027-07-13', weather_code: 63, temp_max: 17, temp_min: 12, precipitation_mm: 9,
      precipitation_probability: 90, wind_gusts_kmh: 30, location_name: 'Lisbon',
    }],
  })
  api.mock('GET', `/api/trips/${TRIP_ID}/days/d2/indoor-ideas`, {
    body: {
      anchor: { name: 'Alfama', longitude: -9.13, latitude: 38.71 },
      radius_m: 5000,
      ideas: [
        { place: place('p-oc', 'Oceanario', 'aquarium'), category: 'aquarium', distance_m: 4200, open_today: 'open', opening_hours: 'Mo-Su 10:00-20:00' },
        { place: place('p-cafe', 'Cafe Azul', 'cafe'), category: 'cafe', distance_m: 600, open_today: 'unknown', opening_hours: null },
      ],
    },
  })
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
  await expect(stops).toHaveCount(2)
  await expect(stops.nth(1)).toContainText('Oceanario')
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
