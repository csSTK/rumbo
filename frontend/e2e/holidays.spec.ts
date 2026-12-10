import type { Page } from '@playwright/test'
import { type ApiMock, expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'

const trip = {
  id: TRIP_ID,
  title: 'Berlin',
  start_date: '2026-10-03',
  end_date: '2026-10-04',
  travel_style: 'road_trip',
  vehicle_profile: 'car',
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
}

const UNITY = { local_name: 'Tag der Deutschen Einheit', name: 'German Unity Day' }
const SECOND = { local_name: 'Zweiter Testtag', name: 'Second Test Day' }

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 } })
      : route.fulfill({ status: 200, body: '' }),
  )
}

function backend(api: ApiMock, holidays: unknown[]) {
  api.signedIn()
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addDay('d2', TRIP_ID, 1)
  server.addPlace('p1', 'Berlin', 13.4, 52.52)
  server.addStop('s1', 'd1', 0, 'p1')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('POST', `/api/trips/${TRIP_ID}/legs/recompute`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/holidays`, { body: holidays })
}

const day1 = (holidays: HolidayName[]) => [{ day_id: 'd1', date: '2026-10-03', country: 'DE', holidays }]
type HolidayName = { local_name: string; name: string }

test('the day view shows a holiday badge on a holiday only', async ({ page, api }) => {
  backend(api, day1([UNITY]))
  await blockTiles(page)
  await page.clock.setFixedTime('2026-12-01T08:00:00Z') // after the trip: no redirect to Today

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Day 1', exact: true }).click()
  await expect(page.getByRole('group', { name: /Public holiday: Tag der Deutschen Einheit/ })).toBeVisible()

  await page.getByRole('button', { name: 'Day 2', exact: true }).click()
  await expect(page.getByRole('group', { name: /Public holiday/ })).toHaveCount(0)
})

test('the day view lists two holidays of one day', async ({ page, api }) => {
  backend(api, day1([UNITY, SECOND]))
  await blockTiles(page)
  await page.clock.setFixedTime('2026-12-01T08:00:00Z')

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Day 1', exact: true }).click()
  await expect(page.getByRole('group', { name: /Public holiday: Tag der Deutschen Einheit/ })).toBeVisible()
  await expect(page.getByRole('group', { name: /Public holiday: Zweiter Testtag, Second Test Day/ })).toBeVisible()
})

test('Today shows the holiday badge in the day header', async ({ page, api }) => {
  backend(api, day1([UNITY]))
  await blockTiles(page)
  await page.clock.setFixedTime('2026-10-03T08:00:00Z')

  await page.goto(`/trips/${TRIP_ID}/today`)
  await expect(page.getByRole('heading', { name: /Day 1/ })).toBeVisible()
  await expect(page.getByRole('group', { name: /Public holiday: Tag der Deutschen Einheit/ })).toBeVisible()
})

test('the stored copy answers when the holidays request fails', async ({ page, api }) => {
  backend(api, day1([UNITY]))
  await blockTiles(page)
  await page.clock.setFixedTime('2026-12-01T08:00:00Z')

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Day 1', exact: true }).click()
  await expect(page.getByRole('group', { name: /Public holiday/ })).toBeVisible()

  // Later routes win: from here on the holidays request fails at the network level.
  await page.route(`**/api/trips/${TRIP_ID}/holidays`, (route) => route.abort('internetdisconnected'))
  await page.reload()
  await page.getByRole('button', { name: 'Day 1', exact: true }).click()
  await expect(page.getByRole('group', { name: /Public holiday: Tag der Deutschen Einheit/ })).toBeVisible()
})

test('German UI shows only the local name of a German holiday', async ({ page, api }) => {
  backend(api, day1([UNITY]))
  // The user's locale setting selects the German UI (see german.spec.ts).
  api.mock('GET', '/api/auth/me', {
    body: { id: 'u1', email: 'ada@example.com', display_name: '', home_currency: 'EUR', locale: 'de', theme: 'system' },
  })
  await blockTiles(page)
  await page.clock.setFixedTime('2026-12-01T08:00:00Z')

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Tag 1', exact: true }).click()
  const badge = page.getByRole('group', { name: 'Feiertag: Tag der Deutschen Einheit', exact: true })
  await expect(badge).toBeVisible()
  // The English name is hidden for DE holidays in the German UI.
  await expect(badge).toHaveText('Tag der Deutschen Einheit')
  await expect(page.getByText('German Unity Day')).toHaveCount(0)
})
