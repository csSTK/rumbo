import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'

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
  created_at: '2026-11-09T10:00:00Z',
  updated_at: '2026-11-09T10:00:00Z',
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
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
}

function backend(api: Parameters<typeof serveSync>[0], tripOverrides: Record<string, unknown> = {}) {
  const server = new FakeSyncServer({ trip: { ...trip, ...tripOverrides }, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addDay('d2', TRIP_ID, 1)
  server.addPlace('p1', 'Lisbon', -9.14, 38.72)
  server.addPlace('p2', 'Evora', -7.91, 38.57)
  server.addStop('s1', 'd1', 0, 'p1')
  server.addStop('s2', 'd2', 0, 'p2')
  serveSync(api, server)
  return server
}

test('export the trip as GPX and as a calendar file', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  backend(api, { ...trip, start_date: '2027-06-01', end_date: '2027-06-02' })
  await page.goto(`/trips/${TRIP_ID}`)

  await page.getByRole('button', { name: 'More', exact: true }).click()
  const menu = page.getByRole('menu', { name: 'Trip actions' })
  await expect(menu.getByRole('menuitem', { name: 'GPX (this day)' })).toHaveCount(0)

  const gpx = page.waitForEvent('download')
  await menu.getByRole('menuitem', { name: 'GPX (whole trip)' }).click()
  const gpxFile = await gpx
  expect(gpxFile.suggestedFilename()).toBe('Portugal.gpx')
  await expect(menu).toHaveCount(0)

  // a selected day adds its own GPX
  await page.getByRole('region', { name: 'Day plan' }).getByRole('button', { name: 'Day 2', exact: true }).click()
  await page.getByRole('button', { name: 'More', exact: true }).click()
  const day = page.waitForEvent('download')
  await page.getByRole('menuitem', { name: 'GPX (this day)' }).click()
  expect((await day).suggestedFilename()).toBe('Portugal-day-2.gpx')

  const ics = page.waitForEvent('download')
  await page.getByRole('button', { name: 'More', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Add to calendar (.ics)' }).click()
  expect((await ics).suggestedFilename()).toBe('Portugal.ics')
})

test('add to calendar is disabled with a hint while nothing is dated', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  backend(api)
  await page.goto(`/trips/${TRIP_ID}`)

  await page.getByRole('button', { name: 'More', exact: true }).click()
  const menu = page.getByRole('menu', { name: 'Trip actions' })
  const ics = menu.getByRole('menuitem', { name: 'Add to calendar (.ics)' })
  await expect(ics).toBeDisabled()
  await expect(page.getByText('Nothing to add yet: set a start date or add a booking with a time.')).toBeVisible()
})
