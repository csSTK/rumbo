import type { Page } from '@playwright/test'
import { expect as baseExpect, test } from './fixtures/api'
import { appRendered, blockTiles, boxSettled, line, LOAD, MAP_SPEC_TIMEOUT, scrollIdle, touch, type Point } from './fixtures/phone'
import { withoutWebGL } from './fixtures/tiles'
import { mockMembersPage } from './fixtures/members'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const expect = baseExpect

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID,
  title: 'Lisbon weekend',
  start_date: null,
  end_date: null,
  travel_style: 'city_trip',
  vehicle_profile: null,
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
  version: 1,
  created_at: NOW,
  updated_at: NOW,
  role: 'owner',
}

/** A trip with enough content that every screen scrolls on a phone. */
async function setup(page: Page, api: Parameters<Parameters<typeof test>[2]>[0]['api'], path = '') {
  api.signedIn()
  await blockTiles(page)
  // No test here looks at the map; software WebGL would block the page on a slow machine.
  await withoutWebGL(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  for (let i = 0; i < 14; i++) {
    server.addPlace(`p${i}`, `Place ${i}`, -9.13 + i * 0.01, 38.71)
    server.addStop(`s${i}`, 'd1', i, `p${i}`)
  }
  for (let i = 0; i < 30; i++) {
    server.checklist_items.push({
      id: `c${i}`, version: 1, trip_id: TRIP_ID, title: `Item ${i}`, category: null, assignee_user_id: null,
      checked_at: null, checked_by_user_id: null, position: i, created_at: NOW, updated_at: NOW, deleted_at: null,
    })
    server.addBooking(`b${i}`, TRIP_ID, { type: 'other', provider: `Provider ${i}` })
    server.expenses.push({
      id: `x${i}`, version: 1, trip_id: TRIP_ID, day_id: 'd1', booking_id: null, paid_by_user_id: 'u1',
      category: 'food', amount_minor: 1000 + i, currency: 'EUR', amount_trip_minor: 1000 + i, fx_rate: '1',
      spent_on: '2026-11-10', note: `Lunch ${i}`, split_method: 'none', shares: [],
      created_at: NOW, updated_at: NOW, deleted_at: null,
    })
    server.wishlist_items.push({
      id: `w${i}`, version: 1, trip_id: TRIP_ID, place_id: `p${i % 14}`, note: `Wish ${i}`, category: 'sights',
      added_by_user_id: 'u1', position: i, created_at: NOW, updated_at: NOW, deleted_at: null,
    })
  }
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, {
    body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }],
  })
  api.mock('GET', `/api/trips/${TRIP_ID}/invites`, { body: [] })
  mockMembersPage(api, TRIP_ID)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', '/api/auth/me', {
    body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' },
  })
  await page.goto(`/trips/${TRIP_ID}${path}`, { timeout: LOAD })
}

const swipeUp = (page: Page, from: Point, distance = 300) => touch(page, [line(from, { x: from.x, y: from.y - distance }, 15)])

test.describe('phone screens (city trip)', () => {
  test.describe.configure({ timeout: MAP_SPEC_TIMEOUT })

  /** Opens the trip and waits until the compact header and the half sheet are rendered. */
  async function planReady(page: Page, api: Parameters<Parameters<typeof test>[2]>[0]['api']) {
    await setup(page, api)
    const sheet = page.getByRole('region', { name: 'Day plan' })
    await expect(sheet).toHaveAttribute('data-snap', 'half', { timeout: LOAD })
    await expect(page.locator('.trip-page__header').getByRole('heading', { name: 'Lisbon weekend' })).toBeVisible({ timeout: LOAD })
    await expect(sheet.getByRole('button', { name: 'Resize' })).toBeVisible({ timeout: LOAD })
    return sheet
  }

  test('Plan tab: the trip header leaves the map and the half sheet uncovered', async ({ page, api }) => {
    const sheet = await planReady(page, api)
    const sheetBox = await boxSettled(sheet)
    const header = (await page.locator('.trip-page__header').boundingBox())!
    // Nothing of the header may sit behind the sheet, and a map band must stay visible above it.
    expect(header.y + header.height, 'header bottom vs sheet top').toBeLessThanOrEqual(sheetBox.y)
  })

  test('sheet handle: touch drag moves peek, half and full', async ({ page, api }) => {
    const sheet = await planReady(page, api)
    const handle = await boxSettled(sheet.getByRole('button', { name: 'Resize' }))
    const grip: Point = { x: handle.x + handle.width / 2, y: handle.y + handle.height / 2 }
    await touch(page, [line(grip, { x: grip.x, y: grip.y - 220 })])
    await expect(sheet).toHaveAttribute('data-snap', 'full')
    const now = await boxSettled(sheet.getByRole('button', { name: 'Resize' }))
    const g2: Point = { x: now.x + now.width / 2, y: now.y + now.height / 2 }
    await touch(page, [line(g2, { x: g2.x, y: g2.y + 400 })])
    await expect(sheet).toHaveAttribute('data-snap', 'peek')
  })

  test('Map tab: touch drag on the handle lifts the sheet from its peek and back', async ({ page, api }) => {
    await setup(page, api)
    const sheet = page.getByRole('region', { name: 'Day plan' })
    const mapTab = page.getByRole('navigation', { name: 'Trip' }).getByRole('button', { name: 'Map' })
    await expect(mapTab).toBeVisible({ timeout: LOAD })
    await mapTab.click()
    await expect(sheet).toHaveAttribute('data-snap', 'peek', { timeout: LOAD })
    const grip = async (): Promise<Point> => {
      const b = await boxSettled(sheet.getByRole('button', { name: 'Resize' }))
      return { x: b.x + b.width / 2, y: b.y + b.height / 2 }
    }
    const up = await grip()
    await touch(page, [line(up, { x: up.x, y: up.y - 200 })])
    await expect(sheet).not.toHaveAttribute('data-snap', 'peek')
    const down = await grip()
    await touch(page, [line(down, { x: down.x, y: down.y + 400 })])
    await expect(sheet).toHaveAttribute('data-snap', 'peek')
  })

  test('day list scrolls by touch inside the full sheet', async ({ page, api }) => {
    const sheet = await planReady(page, api)
    const dayButton = sheet.getByRole('button', { name: 'Day 1', exact: true })
    await expect(dayButton).toBeVisible({ timeout: LOAD })
    await dayButton.click()
    await expect(sheet.getByRole('list').first()).toBeVisible({ timeout: LOAD })
    const handle = await boxSettled(sheet.getByRole('button', { name: 'Resize' }))
    await touch(page, [line({ x: handle.x + handle.width / 2, y: handle.y + 10 }, { x: handle.x + handle.width / 2, y: 40 })])
    await expect(sheet).toHaveAttribute('data-snap', 'full')
    const body = sheet.locator('.glass-sheet__body')
    const box = await boxSettled(body)
    await swipeUp(page, { x: 195, y: box.y + box.height - 60 }, 300)
    await expect.poll(() => body.evaluate((el) => el.scrollTop)).toBeGreaterThan(100)
  })

  for (const screen of ['checklist', 'bookings', 'budget', 'wishlist']) {
    test(`${screen}: scrolls by touch and the last content ends above the tab bar`, async ({ page, api }) => {
      await setup(page, api, `/${screen}`)
      await expect(page.getByRole('navigation', { name: 'Trip' })).toBeVisible({ timeout: LOAD })
      await appRendered(page)
      // The synced rows arrive after the first render; swiping a still-short page would stop at scrollY 0.
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollHeight), { timeout: LOAD }).toBeGreaterThan(1500)
      // Swipe until the page stops moving (the bottom).
      let last = -1
      for (let i = 0; i < 60; i++) {
        await swipeUp(page, { x: 195, y: 520 }, 400)
        await scrollIdle(page)
        const y = await page.evaluate(() => scrollY)
        if (y === last) break
        last = y
      }
      expect(await page.evaluate(() => scrollY)).toBeGreaterThan(200)
      const gap = await page.evaluate(() => {
        const bar = document.querySelector('.tab-bar')!.getBoundingClientRect()
        // The lowest text leaf of the page body.
        let bottom = 0
        for (const el of document.querySelectorAll('main *, #root *')) {
          if (el.closest('.tab-bar')) continue
          const r = el.getBoundingClientRect()
          if (el.children.length === 0 && (el.textContent ?? '').trim() !== '' && r.height > 0 && getComputedStyle(el).visibility !== 'hidden') bottom = Math.max(bottom, r.bottom)
        }
        return { barTop: bar.top, bottom }
      })
      expect(gap.bottom, 'lowest content bottom vs tab bar top').toBeLessThanOrEqual(gap.barTop)
    })
  }

  for (const path of ['', '/checklist', '/bookings', '/budget', '/wishlist', '/members', '/story', '/today']) {
    test(`${path || 'plan'}: does not overflow the phone width`, async ({ page, api }) => {
      await setup(page, api, path === '' ? '?overview=true' : path)
      await appRendered(page)
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth), { timeout: LOAD }).toBeLessThanOrEqual(390)
    })
  }
})
