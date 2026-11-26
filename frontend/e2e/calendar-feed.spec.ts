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

test('create the calendar subscription, copy it and revoke it', async ({ page, api, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  api.signedIn()
  await blockTiles(page)
  backend(api)
  const feed = { active: false }
  const url = 'https://rumbo.example/calendar/tok_abc.ics'
  api.mock('GET', `/api/trips/${TRIP_ID}/calendar-feed`, {
    respond: () => ({ active: feed.active, created_at: feed.active ? '2026-11-09T10:00:00Z' : null }),
  })
  api.mock('POST', `/api/trips/${TRIP_ID}/calendar-feed`, {
    status: 201,
    respond: () => {
      feed.active = true
      return { url, created_at: '2026-11-09T10:00:00Z' }
    },
  })
  api.mock('DELETE', `/api/trips/${TRIP_ID}/calendar-feed`, {
    status: 204,
    respond: () => {
      feed.active = false
      return null
    },
  })
  await page.goto(`/trips/${TRIP_ID}`)

  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('menuitem', { name: 'Subscribe to calendar' }).click()
  const dialog = page.getByRole('dialog', { name: 'Subscribe to calendar' })
  await dialog.getByRole('button', { name: 'Create calendar link' }).click()
  await expect(dialog.getByLabel('Calendar link')).toHaveValue(url)
  await expect(dialog.getByText(/shown only once/)).toBeVisible()
  await expect(dialog.getByRole('link', { name: 'Open in calendar' })).toHaveAttribute(
    'href',
    'webcal://rumbo.example/calendar/tok_abc.ics',
  )
  await dialog.getByRole('button', { name: 'Copy' }).click()
  await expect(dialog.getByRole('button', { name: 'Copied' })).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(url)

  // reopened: only the status, no URL
  await dialog.getByRole('button', { name: 'Close' }).click()
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('menuitem', { name: 'Subscribe to calendar' }).click()
  await expect(dialog.getByRole('button', { name: 'Replace link' })).toBeVisible()
  await expect(dialog.getByLabel('Calendar link')).toHaveCount(0)

  await dialog.getByRole('button', { name: 'Revoke link' }).click()
  await dialog.getByRole('button', { name: 'Yes, continue' }).click()
  await expect(dialog.getByRole('button', { name: 'Create calendar link' })).toBeVisible()
})
