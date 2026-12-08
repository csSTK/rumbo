import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NEW_ID = '22222222-2222-4222-8222-222222222222'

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
  server.addPlace('p1', 'Lisbon', -9.14, 38.72)
  server.addStop('s1', 'd1', 0, 'p1')
  serveSync(api, server)
}

test('duplicate a trip and land in the new trip', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  backend(api)
  let body: unknown = null
  api.mock('POST', `/api/trips/${TRIP_ID}/duplicate`, {
    status: 201,
    respond: (request) => {
      body = request.postDataJSON()
      return { ...trip, id: NEW_ID, title: 'Portugal (copy)' }
    },
  })
  api.mock('GET', `/api/trips/${NEW_ID}/feasibility`, { body: [] })
  await page.goto(`/trips/${TRIP_ID}`)

  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('menuitem', { name: 'Duplicate trip' }).click()
  const dialog = page.getByRole('dialog', { name: 'Duplicate trip' })
  await expect(dialog.getByLabel('Title')).toHaveValue('Portugal')
  await dialog.getByLabel('Title').fill('Portugal (copy)')
  await dialog.getByRole('button', { name: 'Duplicate' }).click()

  await expect(page).toHaveURL(new RegExp(`/trips/${NEW_ID}`))
  await expect(page.getByRole('dialog', { name: 'Duplicate trip' })).toHaveCount(0)
  expect(body).toEqual({ title: 'Portugal (copy)', start_date: null })
})

test('save a trip as a template and see the confirmation link', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  backend(api)
  let body: unknown = null
  api.mock('POST', `/api/trips/${TRIP_ID}/templates`, {
    status: 201,
    respond: (request) => {
      body = request.postDataJSON()
      return {
        id: 'tpl-1', title: 'Portugal', description: 'Coast', travel_style: 'road_trip', day_count: 1,
        stay_names: [], preview_points: [], created_at: trip.created_at, updated_at: trip.updated_at,
      }
    },
  })
  await page.goto(`/trips/${TRIP_ID}`)

  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('menuitem', { name: 'Save as template' }).click()
  const dialog = page.getByRole('dialog', { name: 'Save as template' })
  await dialog.getByLabel('Description').fill('Coast')
  await dialog.getByRole('button', { name: 'Save template' }).click()

  await expect(dialog.getByText('Template saved.')).toBeVisible()
  await expect(dialog.getByRole('link', { name: 'My templates' })).toBeVisible()
  expect(body).toEqual({ title: 'Portugal', description: 'Coast' })
})

test('start a trip from My templates', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  backend(api)
  const template = {
    id: 'tpl-1', title: 'Portugal coast', description: 'Ten relaxed days', travel_style: 'road_trip', day_count: 10,
    stay_names: ['Lisboa', 'Porto'], preview_points: [[-9.1, 38.7], [-8.6, 41.1]],
    created_at: trip.created_at, updated_at: trip.updated_at,
  }
  api.mock('GET', '/api/templates', { body: [template] })
  let body: unknown = null
  api.mock('POST', '/api/templates/tpl-1/trips', {
    status: 201,
    respond: (request) => {
      body = request.postDataJSON()
      return { ...trip, id: NEW_ID, title: 'Portugal coast' }
    },
  })
  api.mock('GET', `/api/trips/${NEW_ID}/feasibility`, { body: [] })
  await page.goto('/templates')

  await expect(page.getByRole('heading', { name: 'My templates', level: 1 })).toBeVisible()
  await expect(page.getByText('Ten relaxed days')).toBeVisible()
  await expect(page.getByText('Lisboa, Porto')).toBeVisible()
  await page.getByRole('button', { name: 'Use template' }).click()
  const dialog = page.getByRole('dialog', { name: 'Start a trip from this template' })
  await dialog.getByRole('button', { name: 'Create trip' }).click()

  await expect(page).toHaveURL(new RegExp(`/trips/${NEW_ID}`))
  expect(body).toEqual({ title: 'Portugal coast', start_date: null })
})

test('start a trip from a template through Where to?', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.trips = []
  server.memberships = []
  serveSync(api, server)
  const template = {
    id: 'tpl-1', title: 'Portugal coast', description: null, travel_style: 'road_trip', day_count: 10,
    stay_names: ['Lisboa', 'Porto'], preview_points: [[-9.1, 38.7], [-8.6, 41.1]],
    created_at: trip.created_at, updated_at: trip.updated_at,
  }
  api.mock('GET', '/api/templates', { body: [template] })
  let body: unknown = null
  api.mock('POST', '/api/templates/tpl-1/trips', {
    status: 201,
    respond: (request) => {
      body = request.postDataJSON()
      return { ...trip, id: NEW_ID, title: 'Portugal coast' }
    },
  })
  api.mock('GET', `/api/trips/${NEW_ID}/feasibility`, { body: [] })
  await page.goto('/')

  await page.getByRole('button', { name: 'Plan a new trip' }).click()
  await page.getByRole('dialog', { name: 'Where to?' }).getByRole('button', { name: 'Start from a template' }).click()
  const picker = page.getByRole('dialog', { name: 'Start from a template' })
  await expect(picker.getByText('10 days')).toBeVisible()
  await picker.getByRole('button', { name: /Portugal coast/ }).click()
  const sheet = page.getByRole('dialog', { name: 'Start a trip from this template' })
  await sheet.getByLabel('Start date').fill('2027-05-01')
  await sheet.getByRole('button', { name: 'Create trip' }).click()

  await expect(page).toHaveURL(new RegExp(`/trips/${NEW_ID}`))
  await expect(page.getByRole('dialog', { name: 'Where to?' })).toHaveCount(0)
  expect(body).toEqual({ title: 'Portugal coast', start_date: '2027-05-01' })
})
