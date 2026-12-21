import type { Locator, Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { pinClock } from './fixtures/clock'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

// A tall viewport keeps the whole sheet on screen.
test.use({ viewport: { width: 390, height: 1100 } })

// Before the trip (2026-11-10..12), so /trips/:id shows the plan and not Today.
test.beforeEach(async ({ page }) => {
  await pinClock(page, NOW)
})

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
  api.mock('GET', '/api/auth/me', {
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
  // The daily budget is per person: 60 for each of the two members.
  await expect(day1.getByText(/42.*of.*120/)).toBeVisible()

  await page.getByRole('button', { name: 'Add expense' }).click()
  const sheet = page.getByRole('dialog', { name: 'Add expense' })
  await expect(sheet.getByRole('button', { name: 'Save expense' })).toBeInViewport() // sheet has slid up
  await sheet.getByLabel('Amount', { exact: true }).fill('90')
  await sheet.getByLabel('Category').selectOption('fuel')
  await sheet.getByLabel('Date').fill('2026-11-10')
  await sheet.getByLabel('Note').fill('Diesel')
  await sheet.getByRole('radio', { name: 'Equally' }).check()
  await sheet.getByRole('button', { name: 'Save expense' }).click()

  await expect(day1.getByText('Diesel')).toBeVisible()
  await expect(day1.getByText(/132.*of.*120/)).toBeVisible()
  await expect(day1.getByText(/over budget/i)).toBeVisible()
  await expect.poll(() => server.expenses.find((x) => x.note === 'Diesel')?.split_method).toBe('equal')
  expect(server.expenses.find((x) => x.note === 'Diesel')?.shares).toHaveLength(2)

  await day1.getByRole('button', { name: 'Delete Diesel' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click()
  await expect(day1.getByText('Diesel')).toBeHidden()
  await expect.poll(() => server.expenses.find((x) => x.note === 'Diesel')?.deleted_at).toBeTruthy()
})

test('edits an expense and syncs the change', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)
  await page.goto(`/trips/${TRIP_ID}/budget`)
  const day1 = page.getByRole('region', { name: /^Day 1/ })
  await day1.getByRole('button', { name: 'Edit Dinner' }).click()
  const sheet = page.getByRole('dialog', { name: 'Edit expense' })
  await expect(sheet.getByRole('button', { name: 'Save expense' })).toBeInViewport() // sheet has slid up
  await expect(sheet.getByLabel('Amount', { exact: true })).toHaveValue('42.00')
  await sheet.getByLabel('Amount', { exact: true }).fill('55')
  await sheet.getByLabel('Category').selectOption('activities')
  await sheet.getByLabel('Note').fill('Museum')
  await sheet.getByRole('button', { name: 'Save expense' }).click()

  await expect(day1.getByText('Museum')).toBeVisible()
  await expect(day1.getByText('Dinner')).toBeHidden()
  await expect.poll(() => server.expenses.find((x) => x.id === 'x-dinner')?.amount_minor).toBe(5500)
  expect(server.expenses.find((x) => x.id === 'x-dinner')).toMatchObject({ category: 'activities', note: 'Museum' })
})

test('rejects exact amounts that do not add up', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await page.goto(`/trips/${TRIP_ID}/budget`)
  await page.getByRole('button', { name: 'Add expense' }).click()
  const sheet = page.getByRole('dialog', { name: 'Add expense' })
  await expect(sheet.getByRole('button', { name: 'Save expense' })).toBeInViewport() // sheet has slid up
  await sheet.getByLabel('Amount', { exact: true }).fill('10')
  await sheet.getByRole('radio', { name: 'Exact amounts' }).check()
  await sheet.getByLabel('Amount for Ada').fill('4')
  await expect(sheet.getByRole('status')).toContainText('Left to assign')
  await expect(sheet.getByRole('button', { name: 'Save expense' })).toBeDisabled()
})

test('the add sheet stays above the phone tab bar', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await page.goto(`/trips/${TRIP_ID}/budget`)
  await page.getByRole('button', { name: 'Add expense' }).click()
  const sheet = page.getByRole('dialog', { name: 'Add expense' })
  await expect(sheet.getByRole('button', { name: 'Save expense' })).toBeInViewport()
  const bar = (await page.locator('.tab-bar').boundingBox())!
  // Poll: the sheet is still sliding up when it first appears.
  await expect
    .poll(async () => {
      const save = (await sheet.getByRole('button', { name: 'Save expense' }).boundingBox())!
      return save.y + save.height
    })
    .toBeLessThanOrEqual(bar.y)
})

test('viewers see the expenses but cannot add, edit or delete', async ({ page, api }) => {
  api.signedIn()
  backend(api, 'viewer')
  await page.goto(`/trips/${TRIP_ID}/budget`)
  await expect(page.getByText('Dinner')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Add expense' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^Delete/ })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^Edit/ })).toHaveCount(0)
})

function splitExpense(server: FakeSyncServer) {
  server.expenses.push({
    id: 'x-split', version: 1, trip_id: TRIP_ID, day_id: 'd1', booking_id: null, paid_by_user_id: 'u1',
    category: 'fuel', amount_minor: 3000, currency: 'EUR', amount_trip_minor: 3000, fx_rate: '1',
    spent_on: '2026-11-10', note: 'Diesel', split_method: 'equal',
    shares: [{ user_id: 'u1', share_minor: 1500, weight: null }, { user_id: 'u2', share_minor: 1500, weight: null }],
    created_at: NOW, updated_at: NOW, deleted_at: null,
  })
}

test('shows balances, settles a suggestion and undoes it', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)
  splitExpense(server)
  await page.goto(`/trips/${TRIP_ID}/budget`)

  const balances = page.getByRole('region', { name: 'Balances' })
  await expect(balances.getByText(/Bo/)).toBeVisible()
  await expect(balances.getByText(/owes/)).toBeVisible()
  const settle = page.getByRole('region', { name: 'Settle up' })
  await expect(settle.getByText('Bo pays you')).toBeVisible()

  await page.getByRole('button', { name: 'Mark as settled: Bo pays you' }).click()
  await expect(page.getByText('All settled.')).toBeVisible()
  const list = page.getByRole('region', { name: 'Settlements' })
  await expect(list.getByText('Bo paid you')).toBeVisible()
  await expect.poll(() => server.settlements.find((s) => !s.deleted_at)?.amount_minor).toBe(1500)

  await page.getByRole('button', { name: 'Undo settlement: Bo paid you' }).click()
  await expect(page.getByRole('region', { name: 'Settlements' })).toHaveCount(0)
  await expect(settle.getByText('Bo pays you')).toBeVisible()
  await expect.poll(() => server.settlements.some((s) => s.deleted_at)).toBe(true)
})

test('viewers see balances but cannot settle', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api, 'viewer')
  splitExpense(server)
  await page.goto(`/trips/${TRIP_ID}/budget`)
  await expect(page.getByRole('region', { name: 'Settle up' }).getByText('Bo pays you')).toBeVisible()
  await expect(page.getByRole('button', { name: /Mark as settled/ })).toHaveCount(0)
})

test.describe('desktop panel', () => {
  test.use({ viewport: { width: 1280, height: 800 } })

  test('shows the budget in the side panel without overflow and opens the add sheet above the map', async ({ page, api }) => {
    api.signedIn()
    backend(api)
    await page.goto(`/trips/${TRIP_ID}/budget`)
    const panel = page.locator('.trip-shell__panel')
    await expect(panel.getByRole('heading', { name: 'Budget' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Back to trip' })).toHaveCount(0)
    const overflow = await panel.evaluate((el) => el.scrollWidth > el.clientWidth)
    expect(overflow).toBe(false)
    await page.getByRole('button', { name: 'Add expense' }).click()
    const sheet = page.getByRole('dialog', { name: 'Add expense' })
    await expect(sheet.getByRole('button', { name: 'Save expense' })).toBeInViewport()
    // The overlay must cover the whole viewport, not be trapped in the 400 px panel.
    await expectCoversViewport(page, page.locator('.budget-backdrop'))
    await sheet.getByRole('button', { name: 'Cancel' }).click()

    await page.getByRole('button', { name: 'Delete Dinner' }).click()
    await expect(page.getByRole('alertdialog')).toBeVisible()
    await expectCoversViewport(page, page.locator('.sheet-backdrop'))
  })
})

async function expectCoversViewport(page: Page, backdrop: Locator) {
  await expect(backdrop).toBeVisible()
  const box = await backdrop.boundingBox()
  const vp = page.viewportSize()!
  expect(box!.x).toBeLessThanOrEqual(1)
  expect(box!.width).toBeGreaterThanOrEqual(vp.width - 1)
}
