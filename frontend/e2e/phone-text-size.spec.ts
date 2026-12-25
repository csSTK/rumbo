import type { Page } from '@playwright/test'
import { type ApiMock, expect, test } from './fixtures/api'
import { LOAD, MAP_SPEC_TIMEOUT } from './fixtures/phone'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'
import { blockTiles, withoutWebGL } from './fixtures/tiles'

/** At a 200% root font (32 px) on a 390 px phone and in French on 320 px, the tab bar, the home header, the compact
 *  trip header and the budget page still fit: nothing is pushed off the screen, controls do not overlap. */

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: '2027-07-12', end_date: '2027-07-14', travel_style: 'city_trip',
  vehicle_profile: null, max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: 6000,
  daily_budget_currency: 'EUR', cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

function backend(api: ApiMock, locale: string) {
  api.signedIn()
  api.mock('GET', '/api/auth/me', {
    body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale, theme: 'system' },
  })
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  for (let i = 0; i < 3; i++) {
    server.expenses.push({
      id: `x${i}`, version: 1, trip_id: TRIP_ID, day_id: 'd1', booking_id: null, paid_by_user_id: 'u1',
      category: ['food', 'lodging', 'fuel'][i], amount_minor: 12345 + i * 700, currency: 'EUR',
      amount_trip_minor: 12345 + i * 700, fx_rate: '1', spent_on: '2027-07-12', note: `Expense ${i}`,
      split_method: 'none', shares: [], created_at: NOW, updated_at: NOW, deleted_at: null,
    })
  }
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, {
    body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }],
  })
  api.mock('GET', `/api/trips/${TRIP_ID}/invites`, { body: [] })
}
/** The browser text size at 200%: tokens are in rem, so a 32 px root font scales the whole UI. */
const bigText = (page: Page) => page.addStyleTag({ content: 'html { font-size: 32px !important; }' })


type Box = { x: number; y: number; width: number; height: number }
const box = async (page: Page, name: string | RegExp, role: 'button' | 'link' | 'tab' = 'button'): Promise<Box> => {
  const b = await page.getByRole(role, { name }).first().boundingBox()
  expect(b, `${name} has a box`).not.toBeNull()
  return b as Box
}
const overlap = (a: Box, b: Box) =>
  a.x < b.x + b.width - 1 && b.x < a.x + a.width - 1 && a.y < b.y + b.height - 1 && b.y < a.y + a.height - 1

const scrollWidth = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth)

test.describe('text size', () => {
  test.describe.configure({ timeout: MAP_SPEC_TIMEOUT })

  test.beforeEach(async ({ page }) => {
    await blockTiles(page)
    await withoutWebGL(page)
  })

  test('200% text on 390 px: all four tabs are inside the bar and the screen', async ({ page, api }) => {
    backend(api, 'en')
    await page.setViewportSize({ width: 390, height: 800 })
    await page.goto(`/trips/${TRIP_ID}`, { timeout: LOAD, waitUntil: 'domcontentloaded' })
    await bigText(page)
    const bar = page.locator('.tab-bar')
    await expect(bar).toBeVisible({ timeout: LOAD })
    const barBox = (await bar.boundingBox()) as Box
    const tabs = await page.locator('.tab-bar__tab').all()
    expect(tabs).toHaveLength(4)
    for (const tab of tabs) {
      const b = (await tab.boundingBox()) as Box
      expect(b.x).toBeGreaterThanOrEqual(barBox.x - 1)
      expect(b.x + b.width).toBeLessThanOrEqual(barBox.x + barBox.width + 1)
      expect(b.x + b.width).toBeLessThanOrEqual(390)
    }
    expect(await scrollWidth(page)).toBeLessThanOrEqual(390)
  })

  // Media queries in rem follow the browser's default font size, not a font-size set on the root element, so the
  // 32 px root override used elsewhere in this spec does not trigger them. A 200% text setting on a 390 px phone is
  // 12.2 rem wide: the equal 195 px viewport at the default size emulates it.
  test('200% text on 390 px: the home controls do not overlap', async ({ page, api }) => {
    backend(api, 'en')
    await page.setViewportSize({ width: 195, height: 800 })
    await page.goto('/', { timeout: LOAD, waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible({ timeout: LOAD })
    const settings = await box(page, 'Settings', 'link')
    const bell = await box(page, /^Notifications/)
    const out = await box(page, 'Sign out')
    expect(overlap(settings, bell), 'settings/bell').toBe(false)
    expect(overlap(bell, out), 'bell/sign out').toBe(false)
    expect(overlap(settings, out), 'settings/sign out').toBe(false)
    for (const b of [settings, bell, out]) expect(b.x + b.width).toBeLessThanOrEqual(195)
  })

  for (const width of [360, 375, 390]) test(`normal text on ${width} px: the bell stays on the settings row and the content top is unchanged`, async ({ page, api }) => {
    backend(api, 'en')
    await page.setViewportSize({ width, height: 800 })
    await page.goto('/', { timeout: LOAD, waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible({ timeout: LOAD })
    const settings = await box(page, 'Settings', 'link')
    const bell = await box(page, /^Notifications/)
    const out = await box(page, 'Sign out')
    const centre = bell.y + bell.height / 2
    expect(centre).toBeGreaterThan(out.y)
    expect(centre).toBeLessThan(out.y + out.height)
    expect(centre).toBeGreaterThan(settings.y)
    expect(centre).toBeLessThan(settings.y + settings.height)
    // One touch height (44) plus the large gap (32), as before the bell could move to a second row.
    const top = await page.locator('.trips').evaluate((el) => parseFloat(getComputedStyle(el).paddingTop))
    expect(top).toBe(76)
  })

  for (const width of [320, 330, 335, 340, 344, 345, 350, 359]) test(`French on ${width} px: the bell does not overlap Se déconnecter`, async ({ page, api }) => {
    backend(api, 'fr')
    await page.setViewportSize({ width, height: 700 })
    await page.goto('/', { timeout: LOAD, waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('button', { name: 'Se déconnecter' })).toBeVisible({ timeout: LOAD })
    const bell = await box(page, /^Notifications/)
    const out = await box(page, 'Se déconnecter')
    const settings = await box(page, 'Réglages', 'link')
    expect(overlap(bell, out), 'bell/sign out').toBe(false)
    expect(overlap(settings, bell), 'settings/bell').toBe(false)
  })

  test('200% text on 390 px: the compact trip header shows the title', async ({ page, api }) => {
    backend(api, 'en')
    await page.setViewportSize({ width: 390, height: 800 })
    await page.goto(`/trips/${TRIP_ID}`, { timeout: LOAD, waitUntil: 'domcontentloaded' })
    await bigText(page)
    const title = page.locator('.trip-page__title--compact')
    await expect(title).toBeVisible({ timeout: LOAD })
    const w = await title.evaluate((el) => el.clientWidth)
    expect(w).toBeGreaterThan(40)
  })

  test('200% text on 390 px: the budget page does not scroll sideways', async ({ page, api }) => {
    backend(api, 'en')
    await page.setViewportSize({ width: 390, height: 800 })
    await page.goto(`/trips/${TRIP_ID}/budget`, { timeout: LOAD, waitUntil: 'domcontentloaded' })
    await bigText(page)
    await expect(page.getByText('Expense 0')).toBeVisible({ timeout: LOAD })
    // The Edit and Delete buttons render once the role is known; measure only with them in place.
    await expect(page.getByRole('button', { name: 'Edit Expense 0' })).toBeVisible()
    await expect(page.locator('.budget__actions').first()).toBeVisible()
    expect(await scrollWidth(page)).toBeLessThanOrEqual(390)
  })
})
