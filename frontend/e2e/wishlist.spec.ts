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
