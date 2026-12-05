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

function backend(api: Parameters<typeof serveSync>[0]) {
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addDay('d2', TRIP_ID, 1)
  server.addPlace('p1', 'Lisbon', -9.14, 38.72)
  server.addStop('s1', 'd1', 0, 'p1')
  serveSync(api, server)
  return server
}

test('edit the trip, reorder and delete a day, delete the trip', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = backend(api)
  await page.goto(`/trips/${TRIP_ID}`)

  // edit the title
  await page.getByRole('button', { name: 'Edit trip' }).click()
  const dialog = page.getByRole('dialog', { name: 'Edit trip' })
  await dialog.getByLabel('Title').fill('Algarve')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('heading', { name: 'Algarve' })).toBeVisible()
  await expect.poll(() => server.trips[0].title).toBe('Algarve')

  // move day 2 earlier
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 2', exact: true }).click()
  await sheet.getByRole('button', { name: 'More for this day' }).click()
  await sheet.getByRole('button', { name: 'Move day earlier' }).click()
  await expect.poll(() => server.days.find((d) => d.id === 'd2')?.position).toBe(0)

  // the moved day stays open and is now Day 1: delete it after confirming
  await expect(sheet.getByRole('button', { name: 'Day 1', exact: true })).toHaveAttribute('aria-expanded', 'true')
  await expect(sheet.getByRole('button', { name: 'More for this day' })).toHaveAttribute('aria-expanded', 'true') // still open from the move
  await sheet.getByRole('button', { name: 'Delete day' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click()
  await expect.poll(() => server.days.filter((d) => !d.deleted_at).length).toBe(1)
  await expect(sheet.getByRole('button', { name: 'Day 2', exact: true })).toHaveCount(0)

  // delete the trip
  await page.getByRole('button', { name: 'Delete trip' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click()
  await expect(page).toHaveURL('/')
  await expect.poll(() => server.trips[0].deleted_at).toBeTruthy()
})

test('set camper dimensions on the trip and save them through sync', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = backend(api)
  await page.goto(`/trips/${TRIP_ID}`)

  await page.getByRole('button', { name: 'Edit trip' }).click()
  const dialog = page.getByRole('dialog', { name: 'Edit trip' })
  await expect(dialog.getByLabel('Height (m)')).toHaveCount(0)
  await dialog.getByLabel('Vehicle').selectOption('camper')
  await dialog.getByLabel('Height (m)').fill('5')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog.getByRole('alert')).toContainText('Height must be between 1.5 and 4.5 m.')
  await dialog.getByLabel('Height (m)').fill('3,2')
  await dialog.getByLabel('Weight (t)').fill('3.5')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => server.trips[0].vehicle_height_m).toBe(3.2)
  expect(server.trips[0].vehicle_weight_t).toBe(3.5)
})
