import type { Page } from '@playwright/test'
import { type ApiMock, expect, test } from './fixtures/api'
import { appRendered, blockTiles, LOAD } from './fixtures/phone'
import { expectNoSheetClipping } from './fixtures/overflow'
import { withoutWebGL } from './fixtures/tiles'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

/** Long unbroken words (a German compound, a pasted link or token) must wrap inside the phone width. */

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_ID = '22222222-2222-4222-8222-222222222222'
const NOW = '2026-11-09T10:00:00Z'
const WORD = 'Donaudampfschifffahrtsgesellschaft1234567890abc'.slice(0, 45)
const TOKEN = 'https://example.com/' + 'a1b2c3d4e5'.repeat(18)

const tripRow = (id: string, title: string) => ({
  id, title, start_date: null, end_date: null, travel_style: 'city_trip', vehicle_profile: null,
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null,
  cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
})

async function setup(page: Page, api: ApiMock, path: string, width: number, fill?: (s: FakeSyncServer) => void) {
  api.signedIn()
  await page.setViewportSize({ width, height: 800 })
  await blockTiles(page)
  await withoutWebGL(page)
  const server = new FakeSyncServer({ trip: tripRow(TRIP_ID, WORD) as never, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  fill?.(server)
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, {
    body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }],
  })
  api.mock('GET', `/api/trips/${TRIP_ID}/invites`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/days/d1/photos`, { body: [] })
  api.mock('GET', '/api/auth/me', {
    body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' },
  })
  await page.goto(`/trips/${TRIP_ID}${path}`, { timeout: LOAD })
  await appRendered(page)
}

const scrollWidth = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth)

const item = (id: string, trip: string, title: string, position: number) => ({
  id, version: 1, trip_id: trip, title, category: null, assignee_user_id: null,
  checked_at: null, checked_by_user_id: null, position, created_at: NOW, updated_at: NOW, deleted_at: null,
})

for (const width of [320, 390]) {
  test.describe(`${width} px`, () => {
    for (const path of ['/today', '/story']) {
      test(`${path}: a 45-character trip title wraps instead of widening the page`, async ({ page, api }) => {
        await setup(page, api, path, width)
        await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible({ timeout: LOAD })
        await expect.poll(() => scrollWidth(page)).toBeLessThanOrEqual(width)
      })
    }

    test('copy items sheet: a long trip title wraps and the count stays inside its button', async ({ page, api }) => {
      await setup(page, api, '/checklist', width, (s) => {
        s.checklist_items.push(item('c0', TRIP_ID, 'Tent', 0) as never)
        s.trips.push({ ...tripRow(OTHER_ID, WORD), deleted_at: null } as never)
        s.memberships.push({ trip_id: OTHER_ID, role: 'owner' })
        s.checklist_items.push(item('c1', OTHER_ID, 'Boots', 0) as never)
      })
      await page.getByRole('button', { name: 'Copy items from…' }).click({ timeout: LOAD })
      const button = page.getByRole('dialog').locator('.checklist__source')
      await expect(button).toBeVisible()
      const inside = await button.evaluate((b) => {
        const box = b.getBoundingClientRect()
        const count = b.querySelector('.checklist__meta')!.getBoundingClientRect()
        return count.right <= box.right + 1 && count.left >= box.left - 1 && b.scrollWidth <= b.clientWidth + 1
      })
      expect(inside).toBe(true)
      await expectNoSheetClipping(page)
      expect(await scrollWidth(page)).toBeLessThanOrEqual(width)
    })

    test('packing list, bookings and budget: a 200-character string does not widen the page', async ({ page, api }) => {
      const fill = (s: FakeSyncServer) => {
        s.checklist_items.push(item('c0', TRIP_ID, TOKEN, 0) as never)
        s.addBooking('b0', TRIP_ID, { type: 'other', provider: TOKEN })
        s.expenses.push({
          id: 'x0', version: 1, trip_id: TRIP_ID, day_id: 'd1', booking_id: null, paid_by_user_id: 'u1',
          category: 'food', amount_minor: 1000, currency: 'EUR', amount_trip_minor: 1000, fx_rate: '1',
          spent_on: '2026-11-10', note: TOKEN, split_method: 'none', shares: [],
          created_at: NOW, updated_at: NOW, deleted_at: null,
        })
      }
      for (const [path, text] of [['/checklist', TOKEN], ['/bookings', TOKEN], ['/budget', TOKEN]] as const) {
        await setup(page, api, path, width, fill)
        await expect(page.getByText(text).first()).toBeVisible({ timeout: LOAD })
        await expect.poll(() => scrollWidth(page), { message: path }).toBeLessThanOrEqual(width)
      }
    })
  })
}
