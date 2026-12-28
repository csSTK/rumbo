import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID,
  title: 'Lisbon',
  start_date: null,
  end_date: null,
  travel_style: 'city_trip',
  vehicle_profile: null,
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
}

function backend(api: Parameters<typeof serveSync>[0], role = 'owner') {
  const server = new FakeSyncServer({ trip, role })
  server.addPlace('p-castle', 'Castelo de Sao Jorge', -9.133, 38.713)
  server.addPlace('p-market', 'Mercado da Ribeira', -9.146, 38.707)
  server.wishlist_items.push({
    id: 'w-castle', version: 1, trip_id: TRIP_ID, place_id: 'p-castle', note: 'Go at sunset', category: 'sights',
    added_by_user_id: 'u2', position: 0, created_at: NOW, updated_at: NOW, deleted_at: null,
  })
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, {
    body: [
      { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' },
      { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' },
    ],
  })
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', '/api/auth/me', {
    body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' },
  })
  api.mock('GET', '/api/places/search', {
    body: [
      {
        id: 'p-market', name: 'Mercado da Ribeira', longitude: -9.146, latitude: 38.707, address: 'Lisbon',
        country_code: 'PT', timezone: 'Europe/Lisbon', category: null,
      },
    ],
  })
  return server
}

test('adds a place from search and still has it after a reload', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)
  await page.goto('/')
  await page.getByRole('link', { name: /Lisbon/ }).click()
  await page.locator('.trip-rail').getByRole('link', { name: 'Wishlist' }).click()
  await expect(page.getByRole('heading', { name: 'Wishlist' })).toBeVisible()
  await expect(page.locator('.trip-shell__panel').getByText('Castelo de Sao Jorge')).toBeVisible()
  await expect(page.getByText('Go at sunset')).toBeVisible()

  await page.getByRole('searchbox', { name: 'Search places' }).fill('ribeira')
  await page.getByRole('button', { name: 'Save Mercado da Ribeira' }).click()
  await expect(page.locator('.wishlist__name')).toHaveText(['Castelo de Sao Jorge', 'Mercado da Ribeira'])
  await expect.poll(() => server.wishlist_items.filter((i) => i.place_id === 'p-market')).toHaveLength(1)

  await page.reload()
  await expect(page.locator('.wishlist__name')).toHaveText(['Castelo de Sao Jorge', 'Mercado da Ribeira'])
})

test('viewers see the list read-only', async ({ page, api }) => {
  api.signedIn()
  backend(api, 'viewer')
  await page.goto(`/trips/${TRIP_ID}/wishlist`)
  await expect(page.getByText('Castelo de Sao Jorge')).toBeVisible()
  await expect(page.getByRole('searchbox')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^(Edit|Remove|Reorder)/ })).toHaveCount(0)
})

test('a wishlist pin opens a card and Add to day appends the stop to the chosen day', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)
  server.addDay('d1', TRIP_ID, 0)
  server.addDay('d2', TRIP_ID, 1)
  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Castelo de Sao Jorge' }).click()
  const card = page.getByRole('region', { name: 'Saved place Castelo de Sao Jorge' })
  await expect(card.getByText('Go at sunset')).toBeVisible()
  await card.getByRole('button', { name: 'Add to day' }).click()
  await page.getByRole('dialog').getByRole('button', { name: /^Day 2\b/ }).click()
  await expect.poll(() => server.stops.filter((s) => s.day_id === 'd2' && s.place_id === 'p-castle')).toHaveLength(1)
  expect(server.wishlist_items.filter((i) => !i.deleted_at)).toHaveLength(1)
})

test('viewers get the pin card without actions', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api, 'viewer')
  server.addDay('d1', TRIP_ID, 0)
  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Castelo de Sao Jorge' }).click()
  const card = page.getByRole('region', { name: 'Saved place Castelo de Sao Jorge' })
  await expect(card.getByText('Go at sunset')).toBeVisible()
  await expect(card.getByRole('button', { name: /Add to day|Remove/ })).toHaveCount(0)
})

const museum = {
  id: 'p-museum', name: 'Gulbenkian', longitude: -9.15, latitude: 38.74, address: null, country_code: 'PT',
  timezone: 'Europe/Lisbon', category: 'museum', opening_hours: 'Tu-Su 10:00-18:00', details: {},
}

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 } })
      : route.fulfill({ status: 200, body: '' }),
  )
}

test('Save to wishlist from Explore nearby stores the place and shows it on the wishlist', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = backend(api)
  server.addDay('d1', TRIP_ID, 0)
  server.addStop('s1', 'd1', 0, 'p-castle')
  server.addPlace('p-museum', 'Gulbenkian', -9.15, 38.74) // upserted by the real server on search
  await page.route('**/api/places/nearby*', (route) => route.fulfill({ json: [museum] }))
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await sheet.getByRole('button', { name: 'Museums' }).click()
  await sheet.getByRole('button', { name: 'More actions for Gulbenkian' }).click()
  await page.getByRole('menuitem', { name: 'Save to wishlist' }).click()
  await expect(sheet.getByRole('status').filter({ hasText: 'wishlist' })).toHaveText('Gulbenkian saved to the wishlist.')
  await expect.poll(() => server.wishlist_items.filter((i) => i.place_id === 'p-museum' && !i.deleted_at)).toHaveLength(1)

  await page.goto(`/trips/${TRIP_ID}/wishlist`)
  await expect(page.locator('.wishlist__name')).toHaveText(['Castelo de Sao Jorge', 'Gulbenkian'])
})

test('Save to wishlist from the day place search stores the place', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = backend(api)
  server.addDay('d1', TRIP_ID, 0)
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await sheet.getByRole('searchbox', { name: 'Search places' }).fill('ribeira')
  await sheet.getByRole('button', { name: 'More actions for Mercado da Ribeira' }).click()
  await page.getByRole('menuitem', { name: 'Save to wishlist' }).click()
  await expect(sheet.getByText('Mercado da Ribeira saved to the wishlist.')).toBeVisible()
  await expect.poll(() => server.wishlist_items.filter((i) => i.place_id === 'p-market' && !i.deleted_at)).toHaveLength(1)
})

test('Save to wishlist from the road-trip POI search stores the place', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = backend(api)
  server.trips[0]!.travel_style = 'road_trip'
  server.addDay('d1', TRIP_ID, 0)
  server.addStop('s1', 'd1', 0, 'p-castle')
  server.addPlace('p-camp', 'Camping Orbitur', -9.2, 38.7)
  await page.route('**/api/places/nearby*', (route) =>
    route.fulfill({
      json: [{ ...museum, id: 'p-camp', name: 'Camping Orbitur', category: 'campsite', opening_hours: null }],
    }),
  )
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await sheet.getByRole('button', { name: 'Campsites', exact: true }).click()
  await sheet.getByRole('button', { name: 'More actions for Camping Orbitur' }).click()
  await page.getByRole('menuitem', { name: 'Save to wishlist' }).click()
  await expect.poll(() => server.wishlist_items.filter((i) => i.place_id === 'p-camp' && !i.deleted_at)).toHaveLength(1)
})

test('edits note and category, reorders by keyboard and removes after a confirm, all pushed to the server', async ({ page, api }) => {
  test.setTimeout(90_000)
  api.signedIn()
  const server = backend(api)
  server.wishlist_items.push({
    id: 'w-market', version: 1, trip_id: TRIP_ID, place_id: 'p-market', note: null, category: null,
    added_by_user_id: 'u1', position: 1, created_at: NOW, updated_at: NOW, deleted_at: null,
  })
  await page.goto(`/trips/${TRIP_ID}/wishlist`)
  await expect(page.locator('.wishlist__name')).toHaveText(['Castelo de Sao Jorge', 'Mercado da Ribeira'])

  await page.getByRole('button', { name: 'Edit Mercado da Ribeira' }).click()
  const sheet = page.getByRole('dialog', { name: 'Edit Mercado da Ribeira' })
  await sheet.getByLabel('Note').fill('Try the pastries')
  await sheet.getByLabel('Category').fill('food')
  await sheet.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('Try the pastries')).toBeVisible()
  await expect(page.locator('.wishlist__chip', { hasText: 'food' })).toBeVisible()
  await expect.poll(() => server.wishlist_items.find((i) => i.id === 'w-market')).toMatchObject({ note: 'Try the pastries', category: 'food' })

  const handle = page.getByRole('button', { name: 'Reorder Mercado da Ribeira' })
  await handle.focus()
  await handle.press('ArrowUp')
  await expect(page.locator('.wishlist__name')).toHaveText(['Mercado da Ribeira', 'Castelo de Sao Jorge'])
  await expect.poll(() => server.wishlist_items.find((i) => i.id === 'w-market')?.position).toBe(0)
  await page.reload()
  await expect(page.locator('.wishlist__name')).toHaveText(['Mercado da Ribeira', 'Castelo de Sao Jorge'])

  await page.getByRole('button', { name: 'Remove Castelo de Sao Jorge' }).click()
  await page.getByRole('alertdialog').or(page.getByRole('dialog')).getByRole('button', { name: 'Cancel' }).click()
  await expect(page.locator('.wishlist__name')).toHaveCount(2)
  await page.getByRole('button', { name: 'Remove Castelo de Sao Jorge' }).click()
  await page.getByRole('button', { name: 'Remove', exact: true }).click()
  await expect(page.locator('.wishlist__name')).toHaveText(['Mercado da Ribeira'])
  await expect.poll(() => server.wishlist_items.find((i) => i.id === 'w-castle')?.deleted_at).toBeTruthy()
})

test('an item whose place is a stop shows an On Day badge', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)
  server.addDay('d1', TRIP_ID, 0)
  server.addDay('d2', TRIP_ID, 1)
  server.addStop('s1', 'd2', 0, 'p-castle')
  await page.goto(`/trips/${TRIP_ID}/wishlist`)
  await expect(page.locator('.wishlist__chip--day')).toHaveText('On Day 2')
})

test('edits, reorders and removes offline, then syncs once back online', async ({ page, context, api }) => {
  test.setTimeout(90_000)
  // Offline add is not reachable from the wishlist UI (search, Explore and POI need the network), so this covers edit, reorder and remove.
  api.signedIn()
  const server = backend(api)
  server.wishlist_items.push({
    id: 'w-market', version: 1, trip_id: TRIP_ID, place_id: 'p-market', note: null, category: null,
    added_by_user_id: 'u1', position: 1, created_at: NOW, updated_at: NOW, deleted_at: null,
  })
  let offline = false
  await page.route('**/api/**', (route) => (offline ? route.abort('internetdisconnected') : route.fallback()))
  await page.goto(`/trips/${TRIP_ID}/wishlist`)
  await expect(page.locator('.wishlist__name')).toHaveText(['Castelo de Sao Jorge', 'Mercado da Ribeira'])
  offline = true
  await context.setOffline(true)

  await page.getByRole('button', { name: 'Edit Mercado da Ribeira' }).click()
  await page.getByRole('dialog', { name: 'Edit Mercado da Ribeira' }).getByLabel('Note').fill('Offline note')
  await page.getByRole('dialog', { name: 'Edit Mercado da Ribeira' }).getByRole('button', { name: 'Save', exact: true }).click()
  const handle = page.getByRole('button', { name: 'Reorder Mercado da Ribeira' })
  await handle.focus()
  await handle.press('ArrowUp')
  await expect(page.locator('.wishlist__name')).toHaveText(['Mercado da Ribeira', 'Castelo de Sao Jorge'])
  await expect(page.getByText('Offline note')).toBeVisible()
  await page.getByRole('button', { name: 'Remove Castelo de Sao Jorge' }).click()
  await page.getByRole('button', { name: 'Remove', exact: true }).click()
  await expect(page.locator('.wishlist__name')).toHaveText(['Mercado da Ribeira'])
  expect(server.pushes).toHaveLength(0)

  offline = false
  await context.setOffline(false)
  await expect.poll(() => server.wishlist_items.find((i) => i.id === 'w-castle')?.deleted_at).toBeTruthy()
  expect(server.wishlist_items.find((i) => i.id === 'w-market')).toMatchObject({ note: 'Offline note', position: 0 })
})

test('the import button is disabled offline with a hint', async ({ page, context, api }) => {
  api.signedIn()
  backend(api)
  await page.goto(`/trips/${TRIP_ID}/wishlist`)
  const button = page.getByRole('button', { name: 'Import from Google Maps' })
  await expect(button).toBeEnabled()
  await context.setOffline(true)
  await expect(button).toBeDisabled()
  await expect(page.getByText('Importing needs a connection.')).toBeVisible()
  await context.setOffline(false)
  await expect(button).toBeEnabled()
})
