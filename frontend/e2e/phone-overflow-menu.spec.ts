import { type Page } from '@playwright/test'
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
const VIEWPORTS = [{ width: 375, height: 667 }]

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
    await expect(page.getByRole('alert', { name: 'Sync problems' })).toContainText('Their note')
  }
  await page.getByRole('button', { name: 'More' }).click()
  const menu = page.getByRole('menu', { name: 'Trip actions' })
  await expect(menu).toBeVisible()
  return menu
}

/** Opens the menu, then asserts the panel ends above the tab bar and Delete trip is reachable inside it. */
async function expectDeleteReachable(page: Page, api: ApiMock, conflict: boolean) {
  const menu = await openMenu(page, api, conflict)
  await boxSettled(menu) // entrance animation done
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
      panelBottom: panel.bottom, panelTop: panel.top, barTop: bar.top, itemTop: b.top, itemBottom: b.bottom,
      scrolls: panelEl.scrollHeight > panelEl.clientHeight, pageScrollY: scrollY, hit: hit === item || item.contains(hit),
    }
  })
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
