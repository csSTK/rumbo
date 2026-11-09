import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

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

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 } })
      : route.fulfill({ status: 200, body: '' }),
  )
}

test('the trip view lists toll countries with type, days and link; the day shows a badge', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p1', 'Munich', 11.58, 48.14)
  server.addPlace('p2', 'Salzburg', 13.05, 47.8)
  server.addStop('s1', 'd1', 0, 'p1')
  server.addStop('s2', 'd1', 1, 'p2')
  server.legs[0].toll_countries = ['AT']
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', '/api/tolls', {
    body: [{ country_code: 'AT', toll_type: 'vignette', info_url: 'https://example.test/at' }],
  })

  await page.goto(`/trips/${TRIP_ID}`)
  const card = page.getByRole('region', { name: 'Tolls and vignettes' })
  await expect(card.getByText('Austria')).toBeVisible()
  await expect(card.getByText('Vignette required')).toBeVisible()
  await expect(card.getByText('Day 1')).toBeVisible()
  await expect(card.getByRole('link', { name: 'Toll info for Austria' })).toHaveAttribute('href', 'https://example.test/at')

  await page.getByRole('button', { name: 'Day 1' }).click()
  await expect(page.getByText('Vignette: AT')).toBeVisible()
})
