import { type Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { blockTiles, LOAD, MAP_SPEC_TIMEOUT } from './fixtures/phone'
import { scrollContainers } from './fixtures/scroll'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID, title: 'Lisbon weekend', start_date: null, end_date: null, travel_style: 'city_trip', vehicle_profile: null,
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null,
  cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

async function setup(page: Page, api: Parameters<Parameters<typeof test>[2]>[0]['api']) {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  for (let d = 1; d < 14; d++) server.addDay(`d${d + 1}`, TRIP_ID, d)
  for (let i = 0; i < 25; i++) {
    server.addPlace(`p${i}`, `Place ${i}`, -9.13 + i * 0.01, 38.71)
    server.addStop(`s${i}`, 'd1', i, `p${i}`)
  }
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [] })
  api.mock('GET', '/api/auth/me', {
    body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' },
  })
  await page.goto(`/trips/${TRIP_ID}`, { timeout: LOAD })
  // Cause of the old flake (render/sync timing, not an app race): DaySheet renders the day buttons only once the stays live query
  // (`useStays`, Dexie) has resolved, while the 'Pick a day' hint shows as soon as the days are there, so a slow machine showed the
  // hint and the stops without day buttons for a while. The day list renders once the synced days and the stays are in the local store.
  // On a slow machine that takes far longer than the 5 s default; the last day button is the readiness signal.
  await expect(page.getByRole('region', { name: 'Day plan' }).getByRole('button', { name: 'Day 14', exact: true })).toBeAttached({ timeout: LOAD })
}

async function toSnap(page: Page, snap: string) {
  const sheet = page.getByRole('region', { name: 'Day plan' })
  for (let i = 0; i < 4 && (await sheet.getAttribute('data-snap')) !== snap; i++) {
    await sheet.getByRole('button', { name: 'Resize sheet' }).focus()
    await page.keyboard.press((await sheet.getAttribute('data-snap')) === 'full' || snap === 'peek' ? 'ArrowDown' : 'ArrowUp')
  }
  await expect(sheet).toHaveAttribute('data-snap', snap)
}

test.describe('day sheet scrolling on a phone', () => {
  test.setTimeout(MAP_SPEC_TIMEOUT)

  for (const snap of ['half', 'full']) {
    test(`overview at the ${snap} detent has exactly one scroll container`, async ({ page, api }) => {
      await setup(page, api)
      await toSnap(page, snap)
      const found = await scrollContainers(page.getByRole('region', { name: 'Day plan' }).getByRole('button', { name: 'Day 14', exact: true }), '.glass-sheet')
      expect(found.map((f) => f.cls)).toEqual(['glass-sheet__body'])
      expect(found[0].overflows).toBe(true)
    })
  }

  test('a day open at the half detent has exactly one scroll container', async ({ page, api }) => {
    await setup(page, api)
    await page.getByRole('region', { name: 'Day plan' }).getByRole('button', { name: 'Day 1', exact: true }).click()
    await expect(page.getByRole('list', { name: 'Timeline of Day 1' })).toBeVisible()
    await toSnap(page, 'half')
    const found = await scrollContainers(page.getByRole('list', { name: 'Timeline of Day 1' }), '.glass-sheet')
    expect(found.map((f) => f.cls)).toEqual(['glass-sheet__body'])
  })

  test('full-height sheet has exactly one scroll container and scrolling moves only it', async ({ page, api }) => {
    await setup(page, api)
    const nav = page.getByRole('navigation', { name: 'Trip' })
    await nav.getByRole('button', { name: 'Plan' }).click()
    await page.getByRole('region', { name: 'Day plan' }).getByRole('button', { name: 'Day 1', exact: true }).click()
    await expect(page.getByRole('list', { name: 'Timeline of Day 1' })).toBeVisible()
    const sheet = page.getByRole('region', { name: 'Day plan' })
    if ((await sheet.getAttribute('data-snap')) !== 'full') {
      await sheet.getByRole('button', { name: 'Resize sheet' }).focus()
      await page.keyboard.press('ArrowUp')
    }
    await expect(sheet).toHaveAttribute('data-snap', 'full')

    const found = await scrollContainers(page.getByRole('list', { name: 'Timeline of Day 1' }), '.glass-sheet')
    expect(found).toHaveLength(1)
    expect(found[0].overflows).toBe(true)

    await page.locator('.glass-sheet__body').evaluate((el) => { el.scrollTop = 200 })
    const after = await page.evaluate(() => ({ page: scrollY, scrolled: [...document.querySelectorAll('*')].filter((e) => e.scrollTop > 0).map((e) => e.className.toString()) }))
    expect(after.page).toBe(0)
    expect(after.scrolled).toEqual(['glass-sheet__body'])
  })
})
