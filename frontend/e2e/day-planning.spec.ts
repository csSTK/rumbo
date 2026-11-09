import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'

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
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: TILEJSON })
      : route.fulfill({ status: 200, body: '' }),
  )
}

interface FakeStop {
  id: string
  day_id: string
  position: number
  place_id: string
  place: { id: string; name: string; longitude: number; latitude: number; country_code: string }
  kind: string
  planned_arrival: null
  planned_departure: null
  duration_minutes: null
  notes: string | null
  source: string
  version: number
  created_at: string
  updated_at: string
}

function stop(id: string, name: string, lng: number, lat: number, position: number): FakeStop {
  return {
    id,
    day_id: 'd1',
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
    created_at: NOW,
    updated_at: NOW,
  }
}

/** Stateful fake of the trip, days, stops and place search endpoints. */
async function fakeBackend(page: Page) {
  const day = {
    id: 'd1',
    trip_id: TRIP_ID,
    position: 0,
    title: null,
    notes: null,
    overnight_stop_id: null,
    version: 1,
    created_at: NOW,
    updated_at: NOW,
    stops: [stop('s1', 'Lisbon', -9.14, 38.72, 0), stop('s2', 'Sintra', -9.38, 38.8, 1)],
  }
  await page.route(`**/api/trips/${TRIP_ID}`, (route) => route.fulfill({ json: trip }))
  await page.route(`**/api/trips/${TRIP_ID}/days`, (route) => route.fulfill({ json: [day] }))
  await page.route(`**/api/trips/${TRIP_ID}/legs`, (route) =>
    route.fulfill({
      json: day.stops.slice(1).map((s, i) => ({
        from_stop_id: day.stops[i].id,
        to_stop_id: s.id,
        status: 'computed',
        mode: 'drive',
        distance_m: 30000,
        duration_s: 1800,
        geometry: [
          [day.stops[i].place.longitude, day.stops[i].place.latitude],
          [s.place.longitude, s.place.latitude],
        ],
        toll_countries: [],
      })),
    }),
  )
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) =>
    route.fulfill({
      json:
        day.stops.length > 2
          ? [
              {
                severity: 'warning',
                day_id: 'd1',
                stop_id: null,
                code: 'day_overfull',
                message: 'Day 1 has more than fits in a day.',
              },
            ]
          : [],
    }),
  )
  await page.route('**/api/places/search*', (route) =>
    route.fulfill({
      json: [
        {
          id: 'p-porto',
          name: 'Porto',
          longitude: -8.61,
          latitude: 41.15,
          address: 'Porto, Portugal',
          country_code: 'PT',
          timezone: 'Europe/Lisbon',
          category: 'city',
        },
      ],
    }),
  )
  await page.route(`**/api/trips/${TRIP_ID}/days/d1/stops`, (route) => {
    const created = stop('s3', 'Porto', -8.61, 41.15, day.stops.length)
    day.stops.push(created)
    return route.fulfill({ status: 201, json: created })
  })
  await page.route(new RegExp(`/api/trips/${TRIP_ID}/stops/[^/]+$`), (route) => {
    const request = route.request()
    const id = request.url().split('/').pop()
    const i = day.stops.findIndex((s) => s.id === id)
    if (request.method() === 'DELETE') {
      day.stops.splice(i, 1)
      return route.fulfill({ status: 204 })
    }
    const [moved] = day.stops.splice(i, 1)
    day.stops.splice(request.postDataJSON().position, 0, moved)
    day.stops.forEach((s, k) => (s.position = k))
    return route.fulfill({ json: moved })
  })
}

test('plan a day: add, reorder and remove stops; the map follows', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  await fakeBackend(page)
  await page.goto(`/trips/${TRIP_ID}`)

  const sheet = page.getByRole('region', { name: 'Day plan' })
  await expect(sheet.getByRole('button', { name: 'Resize sheet' })).toBeVisible()
  await sheet.getByRole('button', { name: 'Day 1' }).click()
  const rows = sheet.getByRole('listitem')
  await expect(rows).toHaveCount(2)

  // add via place search
  await sheet.getByRole('searchbox', { name: 'Search places' }).fill('Por')
  await sheet.getByRole('button', { name: 'Add Porto' }).click()
  await expect(rows).toHaveCount(3)
  await expect(page.getByRole('img', { name: 'Porto' })).toBeVisible()

  // reorder with the keyboard
  await sheet.getByRole('button', { name: 'Reorder Porto' }).focus()
  await page.keyboard.press('ArrowUp')
  await expect(rows.nth(1)).toContainText('Porto')

  // detail
  await sheet.getByRole('button', { name: 'Details for Porto' }).click()
  await expect(sheet.getByRole('heading', { name: 'Porto' })).toBeVisible()
  await sheet.getByRole('button', { name: 'Back to day' }).click()

  // remove
  await sheet.getByRole('button', { name: 'Remove Lisbon' }).click()
  await expect(rows).toHaveCount(2)
  await expect(page.getByRole('img', { name: 'Lisbon' })).toHaveCount(0)
})

test('the sheet snaps between peek, half and full', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  await fakeBackend(page)
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await expect(sheet).toHaveAttribute('data-snap', 'half')
  await sheet.getByRole('button', { name: 'Resize sheet' }).press('ArrowUp')
  await expect(sheet).toHaveAttribute('data-snap', 'full')
  await sheet.getByRole('button', { name: 'Resize sheet' }).press('ArrowDown')
  await sheet.getByRole('button', { name: 'Resize sheet' }).press('ArrowDown')
  await expect(sheet).toHaveAttribute('data-snap', 'peek')
})

test('stats follow the day and warnings update after an edit', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  await fakeBackend(page)
  await page.goto(`/trips/${TRIP_ID}`)

  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1' }).click()
  const stats = sheet.getByRole('group', { name: 'Day stats' })
  await expect(stats).toContainText('30 min')
  await expect(stats).toContainText('30 km')
  await expect(sheet.getByRole('button', { name: /more than fits/ })).toHaveCount(0)

  await sheet.getByRole('searchbox', { name: 'Search places' }).fill('Por')
  await sheet.getByRole('button', { name: 'Add Porto' }).click()
  const warning = sheet.getByRole('button', { name: /more than fits/ })
  await expect(warning).toBeVisible()
  await expect(stats).toContainText('1 h')

  await warning.click()
  await expect(sheet.getByRole('region', { name: 'Warning details' })).toContainText('Suggested fix')

  await sheet.getByRole('button', { name: 'Remove Porto' }).click()
  await expect(warning).toHaveCount(0)
})
