import { type Locator, type Page } from '@playwright/test'
import { type ApiMock, expect, test } from './fixtures/api'
import { blockTiles, boxSettled } from './fixtures/phone'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const me = { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' }
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: '2027-05-03', end_date: '2027-05-09', travel_style: 'road_trip',
  vehicle_profile: 'camper', max_drive_minutes_per_day: 300, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

/** Viewports (width x height) the menu is checked at; extend this list to cover more phone sizes. */
const VIEWPORTS = [
  { width: 360, height: 740 },
  { width: 375, height: 667 },
  { width: 390, height: 844 },
  { width: 460, height: 800 },
]

/** Side margin (px) the open panel keeps to the viewport edges; the same 8px as the visual.spec.ts phone check. */
const SIDE_MARGIN = 8

/** Opens the trip page and the overflow menu; `conflict` first provokes a sync conflict so the sync panel is shown. */
async function openMenu(page: Page, api: ApiMock, conflict = false) {
  api.signedIn()
  api.mock('GET', '/api/auth/me', { body: me })
  const server = new FakeSyncServer({ trip: trip as never, role: 'owner' })
  if (conflict) {
    server.addDay('d1', TRIP_ID, 0)
    server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
    server.addStop('s1', 'd1', 0, 'p-s1')
    server.legs = []
    api.mock('GET', '/api/sync', { respond: () => server.pull() })
    api.mock('POST', '/api/sync', {
      respond: (request) => ({
        results: (request.postDataJSON() as { changes: { table: string; id: string }[] }).changes.map((c) => ({
          table: c.table,
          id: c.id,
          status: 'conflict',
          row: { ...server.stops.find((s) => s.id === c.id), version: 9, notes: 'Their note' },
        })),
      }),
    })
    api.mock('GET', `/api/trips/${TRIP_ID}/members`, {
      body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }],
    })
  } else {
    serveSync(api, server)
  }
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  await blockTiles(page)
  await page.goto(`/trips/${TRIP_ID}`)
  if (conflict) {
    const sheet = page.getByRole('region', { name: 'Day plan' })
    await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
    await sheet.getByRole('button', { name: 'Details for Lisbon' }).click()
    await sheet.getByRole('button', { name: 'Edit' }).click()
    await sheet.getByLabel('Notes').fill('My note')
    await sheet.getByRole('button', { name: 'Save' }).click()
    await expect(page.getByRole('region', { name: 'Sync problems' })).toContainText('Their note')
  }
  await page.getByRole('button', { name: 'More' }).click()
  const menu = page.getByRole('menu', { name: 'Trip actions' })
  await expect(menu).toBeVisible()
  return menu
}

/** Every menu item is the topmost element at its centre, so nothing draws over it (scrolls each one into the panel first). */
async function expectItemsUncovered(menu: Locator) {
  const items = menu.getByRole('menuitem')
  const count = await items.count()
  expect(count, 'the menu has items').toBeGreaterThan(0)
  for (let i = 0; i < count; i++) {
    const item = items.nth(i)
    await item.scrollIntoViewIfNeeded()
    const uncovered = await item.evaluate((el) => {
      const b = el.getBoundingClientRect()
      const top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)
      return top === el || el.contains(top)
    })
    expect(uncovered, `nothing covers ${((await item.textContent()) ?? '').trim()}`).toBe(true)
  }
}

/** Opens the menu, then asserts the panel lies inside the viewport with its side margin, ends above the tab bar,
 * no item is covered and Delete trip is reachable inside it. */
async function expectDeleteReachable(page: Page, api: ApiMock, conflict: boolean) {
  const menu = await openMenu(page, api, conflict)
  await boxSettled(menu) // entrance animation done
  await expectItemsUncovered(menu)
  const del = menu.getByRole('menuitem', { name: 'Delete trip' })
  await del.scrollIntoViewIfNeeded()
  const result = await page.evaluate(() => {
    const panelEl = document.querySelector('.trip-overflow__panel:not([hidden])')!
    const panel = panelEl.getBoundingClientRect()
    const bar = document.querySelector('.tab-bar')!.getBoundingClientRect()
    const item = [...panelEl.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.trim() === 'Delete trip')!
    const b = item.getBoundingClientRect()
    const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)
    return {
      panelBottom: panel.bottom, panelTop: panel.top, panelLeft: panel.left, panelRight: panel.right,
      viewportWidth: document.documentElement.clientWidth, barTop: bar.top, itemTop: b.top, itemBottom: b.bottom,
      scrolls: panelEl.scrollHeight > panelEl.clientHeight, pageScrollY: scrollY, hit: hit === item || item.contains(hit),
    }
  })
  expect(result.panelLeft, 'panel keeps the side margin on the left').toBeGreaterThanOrEqual(SIDE_MARGIN)
  expect(result.panelRight, 'panel keeps the side margin on the right').toBeLessThanOrEqual(result.viewportWidth - SIDE_MARGIN)
  expect(result.panelBottom, 'panel ends above the tab bar').toBeLessThanOrEqual(result.barTop)
  expect(result.scrolls, 'the long list scrolls inside the panel').toBe(true)
  expect(result.pageScrollY, 'the page itself did not scroll').toBe(0)
  expect(result.itemTop).toBeGreaterThanOrEqual(result.panelTop)
  expect(result.itemBottom).toBeLessThanOrEqual(result.panelBottom)
  expect(result.hit, 'nothing covers Delete trip').toBe(true)
  await del.click()
}

test.describe('phone trip overflow menu', () => {
  for (const viewport of VIEWPORTS) {
    const size = `${viewport.width}x${viewport.height}`
    test(`Delete trip stays visible above the tab bar and clickable at ${size}`, async ({ page, api }) => {
      await page.setViewportSize(viewport)
      await expectDeleteReachable(page, api, false)
    })

    test(`Delete trip stays reachable with the sync conflict panel shown at ${size}`, async ({ page, api }) => {
      await page.setViewportSize(viewport)
      await expectDeleteReachable(page, api, true)
    })
  }
})

/** Opens Share from the open overflow menu and asserts the dialog is a full-viewport overlay outside the header. */
async function expectShareCoversViewport(page: Page, api: ApiMock) {
  api.mock('GET', `/api/trips/${TRIP_ID}/share-link`, { body: { active: false, created_at: null } })
  await page.getByRole('menuitem', { name: 'Share' }).click()
  const dialog = page.getByRole('dialog', { name: 'Share this trip' })
  await expect(dialog).toBeVisible()
  // The sheet slides in: measure once it has settled.
  const measure = () => dialog.evaluate((el) => {
    const backdrop = el.parentElement as HTMLElement
    const b = backdrop.getBoundingClientRect()
    const d = el.getBoundingClientRect()
    return {
      inHeader: backdrop.closest('.trip-page__header, .trip-panel-header') !== null,
      covers: b.left <= 0 && b.top <= 0 && b.right >= window.innerWidth && b.bottom >= window.innerHeight,
      sheetInside: d.left >= b.left && d.right <= b.right && d.top >= b.top && d.bottom <= b.bottom,
      sheetHeight: d.height,
    }
  })
  await expect.poll(async () => (await measure()).sheetInside, { message: 'the sheet is inside the backdrop' }).toBe(true)
  const result = await measure()
  expect(result.inHeader, 'the share backdrop is not inside a header').toBe(false)
  expect(result.covers, 'the backdrop covers the viewport').toBe(true)
  expect(result.sheetHeight, 'the sheet is not squeezed into the header bar').toBeGreaterThan(150)
}

test.describe('Share sheet from the trip menu', () => {
  test('phone Plan menu opens Share over the whole viewport', async ({ page, api }) => {
    await openMenu(page, api)
    await expectShareCoversViewport(page, api)
  })

  test('a desktop section menu opens Share over the whole viewport', async ({ page, api }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    api.signedIn()
    api.mock('GET', '/api/auth/me', { body: me })
    serveSync(api, new FakeSyncServer({ trip: trip as never, role: 'owner' }))
    api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
    await blockTiles(page)
    await page.goto(`/trips/${TRIP_ID}/bookings`)
    await page.getByRole('button', { name: 'More' }).click()
    await expectShareCoversViewport(page, api)
  })
})
