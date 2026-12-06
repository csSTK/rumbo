import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

test.use({ viewport: { width: 390, height: 1100 } })
// The dev server compiles the budget chunk on first load, which is slow on small machines.
test.setTimeout(90_000)
const LOADED = 60_000 // first sync after a cold dev-server compile

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID,
  title: 'Portugal',
  start_date: '2026-11-10',
  end_date: '2026-11-12',
  travel_style: 'road_trip',
  vehicle_profile: 'car',
  currency: 'EUR',
  fuel_consumption_per_100: '7.00',
  fuel_price: '1.7890',
  fuel_price_currency: 'EUR',
  fuel_price_trip: '1.7890',
  fuel_price_rate_date: null,
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: 6000,
  daily_budget_currency: 'EUR',
  cover_image_url: null,
  version: 1,
  created_at: NOW,
  updated_at: NOW,
}

function backend(api: Parameters<typeof serveSync>[0], overrides: Record<string, unknown> = {}) {
  const server = new FakeSyncServer({ trip: { ...trip, ...overrides } })
  server.addPlace('p1', 'Lisbon', -9.14, 38.72)
  server.addPlace('p2', 'Sintra', -9.38, 38.8)
  server.addPlace('p3', 'Porto', -8.61, 41.15)
  server.addDay('d1', TRIP_ID, 0)
  server.addDay('d2', TRIP_ID, 1)
  // The fake derives a 30 km leg per consecutive pair; the leg to Porto belongs to day 1.
  server.addStop('s1', 'd1', 0, 'p1')
  server.addStop('s2', 'd1', 1, 'p2')
  server.addStop('s3', 'd2', 0, 'p3')
  // One expense comes in the same pull as the trip and legs: seeing it means the data has loaded.
  server.expenses.push({
    id: 'x-dinner', version: 1, trip_id: TRIP_ID, day_id: 'd1', booking_id: null, paid_by_user_id: 'u1',
    category: 'food', amount_minor: 4200, currency: 'EUR', amount_trip_minor: 4200, fx_rate: '1',
    spent_on: '2026-11-10', note: 'Dinner', split_method: 'none', shares: [],
    created_at: NOW, updated_at: NOW, deleted_at: null,
  })
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', '/api/auth/me', {
    body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' },
  })
  return server
}

test('shows the fuel estimate with its total and day line', async ({ page, api }) => {
  api.signedIn()
  backend(api)

  await page.goto(`/trips/${TRIP_ID}/budget`)
  await expect(page.getByText('Dinner')).toBeVisible({ timeout: LOADED })
  const section = page.getByRole('region', { name: 'Fuel estimate' })
  await expect(section).toBeVisible()
  await expect(section.getByText('Estimate', { exact: true })).toBeVisible()
  // 60 km at 7 l/100 km = 4.2 l at 1.789 = 7.51
  await expect(section.getByText('60 km · 4.2 l').first()).toBeVisible()
  await expect(section.getByText(/7\.51/).first()).toBeVisible()
  await expect(section.getByRole('listitem', { name: /^Day 1/ })).toBeVisible()
  await expect(section.getByRole('listitem', { name: /^Day 2/ })).toHaveCount(0)
})

test('shows the charging wording for an EV', async ({ page, api }) => {
  api.signedIn()
  backend(api, { vehicle_profile: 'ev' })
  await page.goto(`/trips/${TRIP_ID}/budget`)
  await expect(page.getByText('Dinner')).toBeVisible({ timeout: LOADED })
  await expect(page.getByRole('region', { name: 'Charging estimate' }).getByText('60 km · 4.2 kWh').first()).toBeVisible()
})

test('hides the estimate when the price is not set', async ({ page, api }) => {
  api.signedIn()
  backend(api, { fuel_price: null, fuel_price_trip: null })
  await page.goto(`/trips/${TRIP_ID}/budget`)
  await expect(page.getByText('Dinner')).toBeVisible({ timeout: LOADED })
  await expect(page.getByRole('region', { name: /estimate/i })).toHaveCount(0)
})

test('adds a day estimate as an expense that shows in the list', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await page.goto(`/trips/${TRIP_ID}/budget`)
  await expect(page.getByText('Dinner')).toBeVisible({ timeout: LOADED })
  const section = page.getByRole('region', { name: 'Fuel estimate' })
  await section.getByRole('listitem', { name: /^Day 1/ }).getByRole('button', { name: /^Add as expense/ }).click()
  const sheet = page.getByRole('dialog', { name: 'Add expense' })
  await expect(sheet.getByLabel('Amount', { exact: true })).toHaveValue('7.51')
  await expect(sheet.getByLabel('Category')).toHaveValue('fuel')
  await expect(sheet.getByLabel('Date')).toHaveValue('2026-11-10')
  await sheet.getByRole('button', { name: 'Save expense' }).click()
  await expect(sheet).toBeHidden()
  await expect(page.getByRole('listitem').filter({ hasText: 'Fuel estimate' })).toBeVisible()
  // The estimate itself stays as it was.
  await expect(section.getByRole('listitem', { name: /^Day 1/ })).toBeVisible()
})

test('enters consumption and price in the trip form and then sees the estimate', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api, {
    fuel_consumption_per_100: null, fuel_price: null, fuel_price_currency: null, fuel_price_trip: null,
  })
  await page.goto(`/trips/${TRIP_ID}?overview=true`)
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('menuitem', { name: 'Edit trip' }).click()
  const edit = page.getByRole('dialog', { name: 'Edit trip' })
  await edit.getByLabel(/Consumption/).fill('7')
  await edit.getByLabel(/Price per/).fill('1.789')
  await edit.getByRole('button', { name: 'Save' }).click()
  await expect
    .poll(() => server.pushes.flat().filter((c) => c.table === 'trips').pop()?.data, { timeout: LOADED })
    .toMatchObject({ fuel_consumption_per_100: '7', fuel_price: '1.789' })

  await page.getByRole('link', { name: 'Budget' }).click()
  await expect(page.getByText('Dinner')).toBeVisible({ timeout: LOADED })
  const section = page.getByRole('region', { name: 'Fuel estimate' })
  await expect(section.getByText('60 km · 4.2 l').first()).toBeVisible({ timeout: LOADED })
  await expect(section.getByText(/7\.51/).first()).toBeVisible()
})
