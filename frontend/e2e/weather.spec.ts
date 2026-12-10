import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'
import { blockTiles, withoutWebGL } from './fixtures/tiles'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'

const trip = {
  id: TRIP_ID,
  title: 'Alps',
  start_date: null,
  end_date: null,
  travel_style: 'road_trip',
  vehicle_profile: 'car',
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
}

test('the day view shows the forecast chip and a weather warning', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  await withoutWebGL(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addDay('d2', TRIP_ID, 1)
  server.addPlace('p1', 'Munich', 11.58, 48.14)
  server.addStop('s1', 'd1', 0, 'p1')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, {
    body: [{ severity: 'warning', day_id: 'd1', stop_id: null, code: 'weather', message: 'Heavy rain expected in Munich.' }],
  })
  api.mock('GET', `/api/trips/${TRIP_ID}/weather`, {
    body: [{
      day_id: 'd1', date: '2026-11-10', weather_code: 65, temp_max: 9.4, temp_min: 3.1, precipitation_mm: 22,
      precipitation_probability: 90, wind_gusts_kmh: 40, location_name: 'Munich',
    }],
  })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Day 1', exact: true }).click()
  await expect(page.getByRole('group', { name: /Rain in Munich/ })).toContainText('9° / 3°')
  await page.getByRole('button', { name: /Heavy rain expected in Munich/ }).click()
  await expect(page.getByText(/Suggested fix: Check the forecast/)).toBeVisible()

  await page.getByRole('button', { name: 'Day 2', exact: true }).click()
  await expect(page.getByRole('group', { name: /in Munich/ })).toHaveCount(0)
})
