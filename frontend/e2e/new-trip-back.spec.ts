import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TILEJSON = {
  tilejson: '3.0.0',
  tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'],
  minzoom: 0,
  maxzoom: 14,
}

const seedTrip = {
  id: '22222222-2222-4222-8222-222222222222',
  title: 'Seed',
  start_date: null,
  end_date: null,
  travel_style: 'road_trip',
  vehicle_profile: null,
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
}

async function setup(page: import('@playwright/test').Page, api: Parameters<Parameters<typeof test>[2]>[0]['api']) {
  api.signedIn()
  const server = new FakeSyncServer({ trip: seedTrip })
  server.trips = []
  server.memberships = []
  server.addPlace('p-porto', 'Porto', -8.61, 41.15)
  server.addPlace('p-lis', 'Lisbon', -9.14, 38.72)
  serveSync(api, server)
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: TILEJSON })
      : route.fulfill({ status: 200, body: '' }),
  )
  await page.route(/\/api\/trips\/[0-9a-f-]{36}\/feasibility$/, (route) => route.fulfill({ json: [] }))
  await page.route('**/api/places/search*', (route) => {
    const lisbon = new URL(route.request().url()).searchParams.get('q')?.startsWith('Lis')
    return route.fulfill({
      json: [
        lisbon
          ? { id: 'p-lis', name: 'Lisbon', longitude: -9.14, latitude: 38.72, address: 'Lisbon, Portugal', country_code: 'PT', timezone: 'Europe/Lisbon', category: 'city' }
          : { id: 'p-porto', name: 'Porto', longitude: -8.61, latitude: 41.15, address: 'Porto, Portugal', country_code: 'PT', timezone: 'Europe/Lisbon', category: 'city' },
      ],
    })
  })
  return server
}



const historyLength = (page: import('@playwright/test').Page) => page.evaluate(() => window.history.length)

test('Where to?: Back closes the sheet and stays on the start screen', async ({ page, api }) => {
  await setup(page, api)
  await page.goto('/')
  const before = await historyLength(page)
  await page.getByRole('button', { name: 'Plan a new trip' }).click()
  await expect(page.getByRole('dialog', { name: 'Where to?' })).toBeVisible()
  await expect(page).toHaveURL(/\?new=true/)
  expect(await historyLength(page)).toBe(before + 1)
  await page.goBack()
  await expect(page.getByRole('dialog')).toBeHidden()
  await expect(page).toHaveURL(/\/$/)
  await expect(page.getByRole('button', { name: 'Plan a new trip' })).toBeVisible()
})

test('Where to?: Escape and Cancel leave no extra history entry', async ({ page, api }) => {
  await setup(page, api)
  await page.goto('/')
  await page.getByRole('button', { name: 'Plan a new trip' }).click()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toBeHidden()
  await expect(page).toHaveURL(/\/$/)
  await page.getByRole('button', { name: 'Plan a new trip' }).click()
  await page.getByRole('dialog', { name: 'Where to?' }).getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByRole('dialog')).toBeHidden()
  await expect(page).toHaveURL(/\/$/)
  // Closing popped our entries: one more Back leaves the start screen instead of reopening the sheet.
  await page.goBack()
  await expect(page).toHaveURL('about:blank')
})

test('Where to?: Back from a created trip lands on the start screen without the sheet', async ({ page, api }) => {
  await setup(page, api)
  await page.goto('/')
  await page.getByRole('button', { name: 'Plan a new trip' }).click()
  const dialog = page.getByRole('dialog', { name: 'Where to?' })
  await dialog.getByRole('searchbox', { name: 'Where to?' }).fill('Por')
  await dialog.getByRole('button', { name: /Porto/ }).click()
  await dialog.getByRole('button', { name: 'Create trip' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Porto' })).toBeVisible()
  await page.goBack()
  await expect(page).toHaveURL(/\/$/)
  await expect(page.getByRole('button', { name: 'Plan a new trip' })).toBeVisible()
  await expect(page.getByRole('dialog', { name: 'Where to?' })).toBeHidden()
})
