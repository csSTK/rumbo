import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

// A tall viewport keeps the whole sheet on screen.
test.use({ viewport: { width: 390, height: 1100 } })

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID,
  title: 'Portugal',
  start_date: '2026-11-10',
  end_date: '2026-11-12',
  travel_style: 'road_trip',
  vehicle_profile: 'car',
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: 6000,
  daily_budget_currency: 'EUR',
  cover_image_url: null,
  version: 1,
  created_at: NOW,
  updated_at: NOW,
}

function backend(api: Parameters<typeof serveSync>[0], role = 'owner') {
  const server = new FakeSyncServer({ trip, role })
  server.addDay('d1', TRIP_ID, 0)
  server.addDay('d2', TRIP_ID, 1)
  server.expenses.push({
    id: 'x-dinner', version: 1, trip_id: TRIP_ID, day_id: 'd1', booking_id: null, paid_by_user_id: 'u1',
    category: 'food', amount_minor: 4200, currency: 'EUR', amount_trip_minor: 4200, fx_rate: '1',
    spent_on: '2026-11-10', note: 'Dinner', split_method: 'none', shares: [],
    created_at: NOW, updated_at: NOW, deleted_at: null,
  })
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, {
    body: [
      { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' },
      { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' },
    ],
  })
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', '/api/me', {
    body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' },
  })
  return server
}

test('opens the budget from the trip, shows spent vs budget, adds a split expense and deletes one', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('link', { name: 'Budget' }).click()
  await expect(page.getByRole('heading', { name: 'Budget' })).toBeVisible()
  const day1 = page.getByRole('region', { name: /^Day 1/ })
  await expect(day1.getByText('Dinner')).toBeVisible()
  await expect(day1.getByText(/42.*of.*60/)).toBeVisible()

  await page.getByRole('button', { name: 'Add expense' }).click()
  const sheet = page.getByRole('dialog', { name: 'Add expense' })
  await expect(sheet.getByRole('button', { name: 'Save expense' })).toBeInViewport() // sheet has slid up
  await sheet.getByLabel('Amount', { exact: true }).fill('30')
  await sheet.getByLabel('Category').selectOption('fuel')
  await sheet.getByLabel('Date').fill('2026-11-10')
  await sheet.getByLabel('Note').fill('Diesel')
  await sheet.getByText('Equally').click({ force: true })
  await sheet.getByRole('button', { name: 'Save expense' }).click()

  await expect(day1.getByText('Diesel')).toBeVisible()
  await expect(day1.getByText(/72.*of.*60/)).toBeVisible()
  await expect(day1.getByText(/over budget/i)).toBeVisible()
  await expect.poll(() => server.expenses.find((x) => x.note === 'Diesel')?.split_method).toBe('equal')
  expect(server.expenses.find((x) => x.note === 'Diesel')?.shares).toHaveLength(2)

  await day1.getByRole('button', { name: 'Delete Diesel' }).click()
  await expect(day1.getByText('Diesel')).toBeHidden()
  await expect.poll(() => server.expenses.find((x) => x.note === 'Diesel')?.deleted_at).toBeTruthy()
})

test('rejects exact amounts that do not add up', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await page.goto(`/trips/${TRIP_ID}/budget`)
  await page.getByRole('button', { name: 'Add expense' }).click()
  const sheet = page.getByRole('dialog', { name: 'Add expense' })
  await expect(sheet.getByRole('button', { name: 'Save expense' })).toBeInViewport() // sheet has slid up
  await sheet.getByLabel('Amount', { exact: true }).fill('10')
  await sheet.getByText('Exact amounts').click({ force: true })
  await sheet.getByLabel('Amount for Ada').fill('4')
  await sheet.getByRole('button', { name: 'Save expense' }).click()
  await expect(sheet.getByRole('alert')).toContainText('add up')
})

test('viewers see the expenses but cannot add or delete', async ({ page, api }) => {
  api.signedIn()
  backend(api, 'viewer')
  await page.goto(`/trips/${TRIP_ID}/budget`)
  await expect(page.getByText('Dinner')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Add expense' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^Delete/ })).toHaveCount(0)
})
