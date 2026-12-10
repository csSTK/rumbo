import { type Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID, title: 'Lisbon, Porto and the whole Algarve coast with the family over the summer holidays', start_date: '2026-12-01', end_date: '2026-12-06', travel_style: 'road_trip', vehicle_profile: 'car',
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: 15000, daily_budget_currency: 'EUR',
  cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

async function open(page: Page, api: Parameters<Parameters<typeof test>[2]>[0]['api'], expanded: boolean) {
  api.signedIn()
  await page.route('https://tiles.openfreemap.org/**', (route) => route.fulfill({ status: 200, body: '' }))
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addDay('d2', TRIP_ID, 1)
  server.addPlace('p-a', 'Alfama', -9.13, 38.71)
  server.addStop('s1', 'd1', 0, 'p-a')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [] })
  api.mock('GET', '/api/ai-settings', {
    body: { active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid', hint: null, base_url: null, model: null }] },
  })
  api.mock('GET', '/api/auth/me', {
    body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' },
  })
  await page.addInitScript((expanded) => { if (expanded) localStorage.setItem('rumbo:trip-panel-expanded', '1') }, expanded)
  await page.setViewportSize({ width: 1280, height: 500 })
  await page.goto(`/trips/${TRIP_ID}`)
}

const sheet = (page: Page) => page.getByRole('region', { name: 'Day plan' })
const chat = (page: Page) => page.getByRole('region', { name: 'Assistant' })

async function openChatFromDay2(page: Page) {
  await sheet(page).getByRole('button', { name: 'Day 2', exact: true }).click()
  await expect(sheet(page).getByRole('list', { name: 'Timeline of Day 2' })).toBeVisible()
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  await expect(chat(page)).toBeVisible()
}

async function expectBackReachable(page: Page) {
  const back = page.getByRole('button', { name: 'Back to trip' })
  await expect(back).toBeVisible()
  const hit = await back.evaluate((el) => {
    const r = el.getBoundingClientRect()
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return !!top && (top === el || el.contains(top))
  })
  expect(hit).toBe(true)
  // The chat header row sits at the top of the panel (not pushed down by the trip header) and inside it.
  const panel = (await page.locator('.trip-page').boundingBox())!
  const box = (await back.boundingBox())!
  expect(box.y).toBeGreaterThanOrEqual(panel.y)
  expect(box.y + box.height).toBeLessThanOrEqual(panel.y + panel.height)
  expect(box.y - panel.y).toBeLessThanOrEqual(64)
}

async function expectRestored(page: Page, expanded: boolean) {
  await expect(chat(page)).toBeHidden()
  await expect(sheet(page).getByRole('list', { name: 'Timeline of Day 2' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Edit trip' })).toBeVisible()
  if (expanded) await expect(page.locator('.trip-page')).toHaveAttribute('data-expanded', '')
  else await expect(page.locator('.trip-page')).not.toHaveAttribute('data-expanded', '')
}

for (const expanded of [false, true]) {
  const label = expanded ? 'expanded' : 'collapsed'

  test(`the chat back button is reachable and restores the day (${label} panel)`, async ({ page, api }) => {
    await open(page, api, expanded)
    await openChatFromDay2(page)
    await expectBackReachable(page)
    await page.getByRole('button', { name: 'Back to trip' }).click()
    await expectRestored(page, expanded)
  })

  test(`Escape closes the chat and restores the day (${label} panel)`, async ({ page, api }) => {
    await open(page, api, expanded)
    await openChatFromDay2(page)
    await page.keyboard.press('Escape')
    await expectRestored(page, expanded)
  })

  test(`browser back closes the chat and restores the day (${label} panel)`, async ({ page, api }) => {
    await open(page, api, expanded)
    await openChatFromDay2(page)
    await page.goBack()
    await expectRestored(page, expanded)
    await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}$`))
  })
}
