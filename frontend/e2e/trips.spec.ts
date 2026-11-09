import { expect, test } from './fixtures/api'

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

function stop(id: string, name: string, lng: number, lat: number, position: number) {
  return {
    id,
    day_id: 'x',
    position,
    place_id: `p-${id}`,
    place: { id: `p-${id}`, name, longitude: lng, latitude: lat, country_code: 'PT' },
    kind: 'sight',
    planned_arrival: null,
    planned_departure: null,
    duration_minutes: null,
    notes: null,
    source: 'manual',
    version: 1,
    created_at: trip.created_at,
    updated_at: trip.updated_at,
  }
}

const days = ['d1', 'd2'].map((id, i) => ({
  id,
  trip_id: trip.id,
  position: i,
  title: null,
  notes: null,
  overnight_stop_id: null,
  version: 1,
  created_at: trip.created_at,
  updated_at: trip.updated_at,
  stops:
    i === 0
      ? [stop('s1', 'Lisbon', -9.14, 38.72, 0), stop('s2', 'Sintra', -9.38, 38.8, 1)]
      : [stop('s3', 'Faro', -7.93, 37.02, 0)],
}))

test('trip map shows markers for the selected day', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  api.mock('GET', `/api/trips/${trip.id}`, { body: trip })
  api.mock('GET', `/api/trips/${trip.id}/days`, { body: days })
  api.mock('GET', `/api/trips/${trip.id}/legs`, { body: [] })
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
  const trips: unknown[] = []
  await page.route('**/api/trips', async (route) => {
    const request = route.request()
    if (request.method() === 'POST') {
      const body = request.postDataJSON()
      trips.push({ ...trip, ...body })
      await route.fulfill({ status: 201, json: trips[trips.length - 1] })
    } else {
      await route.fulfill({ json: trips })
    }
  })
  await page.route(/\/api\/trips\/[0-9a-f-]{36}$/, (route) =>
    route.fulfill({ json: trips[0] }),
  )
  await page.route(/\/api\/trips\/[0-9a-f-]{36}\/days$/, (route) =>
    route.fulfill({ json: [] }),
  )
  await page.route(/\/api\/trips\/[0-9a-f-]{36}\/(legs|feasibility)$/, (route) =>
    route.fulfill({ json: [] }),
  )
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
  await card.click()
  await expect(page.getByRole('heading', { level: 1, name: 'Lofoten' })).toBeVisible()
})
