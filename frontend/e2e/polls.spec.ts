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
  vehicle_profile: 'ev',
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

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({
          json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 },
        })
      : route.fulfill({ status: 200, body: '' }),
  )
}

const option = (id: string, name: string, votes: number) => ({
  id,
  place: { id: `pl-${id}`, name, longitude: -9.2, latitude: 38.76, country_code: 'PT' },
  votes,
})

test('vote on a poll of the day and close it', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
  server.addStop('s1', 'd1', 0, 'p-s1')
  serveSync(api, server)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))

  const poll = (mine: string | null, status = 'open') => ({
    id: 'poll1',
    trip_id: TRIP_ID,
    day_id: 'd1',
    question: 'Where do we sleep?',
    status,
    created_by_user_id: null,
    created_at: NOW,
    options: [option('o1', 'Camping Alfa', mine === 'o1' ? 3 : 2), option('o2', 'Camping Beta', 1)],
    total_votes: 3,
    my_vote_option_id: mine,
  })
  let current = poll(null)
  api.mock('GET', `/api/trips/${TRIP_ID}/polls`, { respond: () => [current] })
  api.mock('POST', `/api/trips/${TRIP_ID}/polls/poll1/vote`, { respond: () => (current = poll('o1')) })
  api.mock('POST', `/api/trips/${TRIP_ID}/polls/poll1/close`, { respond: () => (current = poll('o1', 'closed')) })

  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await sheet.getByRole('button', { name: 'More for this day' }).click()
  const alfa = sheet.getByRole('button', { name: /Camping Alfa/ })
  await expect(page.getByRole('img', { name: 'Camping Alfa' })).toBeVisible()
  await alfa.click()
  await expect(alfa).toHaveAttribute('aria-pressed', 'true')

  await sheet.getByRole('button', { name: 'Close vote' }).click()
  await sheet.getByRole('button', { name: 'Close and add to Day 1' }).click()
  await expect(sheet.getByText('Closed')).toBeVisible()
})
