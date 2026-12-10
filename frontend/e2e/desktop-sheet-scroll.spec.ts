import { type Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { scrollContainers } from './fixtures/scroll'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID, title: 'Lisbon weekend', start_date: null, end_date: null, travel_style: 'city_trip', vehicle_profile: null,
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null,
  cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

async function open(page: Page, api: Parameters<Parameters<typeof test>[2]>[0]['api'], expanded: boolean) {
  api.signedIn()
  await page.route('https://tiles.openfreemap.org/**', (route) => route.fulfill({ status: 200, body: '' }))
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
  await page.addInitScript((expanded) => { if (expanded) localStorage.setItem('rumbo:trip-panel-expanded', '1') }, expanded)
  await page.setViewportSize({ width: 1600, height: 800 })
  await page.goto(`/trips/${TRIP_ID}`)
}

async function openDay(page: Page) {
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await expect(sheet.getByRole('list', { name: 'Timeline of Day 1' })).toBeVisible()
}

test('the expanded desktop panel has one scroll container for the opened day', async ({ page, api }) => {
  await open(page, api, true)
  await openDay(page)
  const found = await scrollContainers(page.getByRole('list', { name: 'Timeline of Day 1' }))
  expect(found).toHaveLength(1)
  expect(found[0].overflows).toBe(true)

  await page.locator('.day-sheet__detail').evaluate((el) => { el.scrollTop = 200 })
  const scrolled = await page.evaluate(() => [...document.querySelectorAll('*')].filter((e) => e.scrollTop > 0).map((e) => e.className.toString()))
  expect(scrolled).toContain('day-sheet__detail')
  expect(scrolled).not.toContain('glass-sheet__body')
})

test('with the save-failed notice shown, the expanded columns still end inside the sheet body', async ({ page, api }) => {
  await open(page, api, true)
  await openDay(page)
  await page.locator('.glass-sheet__body').evaluate((body) => {
    const notice = document.createElement('p')
    notice.className = 'day-sheet__notice'
    notice.textContent = 'Could not save'
    body.prepend(notice)
  })
  const last = page.getByRole('list', { name: 'Timeline of Day 1' }).getByRole('listitem').last()
  await last.scrollIntoViewIfNeeded()
  const columns = await page.locator('.day-sheet__columns').boundingBox()
  const body = await page.locator('.glass-sheet__body').boundingBox()
  const lastBox = await last.boundingBox()
  if (!columns || !body || !lastBox) throw new Error('boxes missing')
  expect(columns.y + columns.height).toBeLessThanOrEqual(body.y + body.height)
  expect(lastBox.y + lastBox.height).toBeLessThanOrEqual(columns.y + columns.height + 1)
})

test('the expanded desktop panel overview has one scroll container', async ({ page, api }) => {
  await open(page, api, true)
  await expect(page.getByRole('region', { name: 'Day plan' }).getByRole('button', { name: 'Day 14', exact: true })).toBeAttached({ timeout: 15_000 })
  const found = await scrollContainers(page.locator('.day-sheet__detail'))
  expect(found.map((f) => f.cls)).toEqual(['day-sheet__detail'])
})

test('the compact desktop panel has one scroll container for the opened day', async ({ page, api }) => {
  await open(page, api, false)
  await openDay(page)
  const found = await scrollContainers(page.getByRole('list', { name: 'Timeline of Day 1' }))
  expect(found.map((f) => f.cls)).toEqual(['glass-sheet__body'])
  expect(found[0].overflows).toBe(true)
})

test('the compact desktop panel overview has one scroll container', async ({ page, api }) => {
  await open(page, api, false)
  await expect(page.getByRole('region', { name: 'Day plan' }).getByRole('button', { name: 'Day 14', exact: true })).toBeAttached({ timeout: 15_000 })
  const found = await scrollContainers(page.getByRole('region', { name: 'Day plan' }).getByRole('button', { name: 'Day 14', exact: true }))
  expect(found.map((f) => f.cls)).toEqual(['glass-sheet__body'])
})

test('the expanded desktop panel columns scroll without a visible scroll bar', async ({ page, api }) => {
  await open(page, api, true)
  await openDay(page)
  for (const selector of ['.day-sheet__list', '.day-sheet__detail']) {
    const column = page.locator(selector)
    const style = await column.evaluate((el) => {
      const box = el as HTMLElement
      const s = getComputedStyle(box)
      return { scrollbarWidth: s.scrollbarWidth, overflowY: s.overflowY, overflows: box.scrollHeight > box.clientHeight, gutter: box.offsetWidth - box.clientWidth }
    })
    expect(style.scrollbarWidth, selector).toBe('none')
    expect(style.overflowY, selector).toBe('auto')
    expect(style.gutter, selector).toBe(0)
    expect(style.overflows, selector).toBe(true)

    // Mouse wheel over this column scrolls it.
    await column.evaluate((el) => { (el as HTMLElement).scrollTop = 0 })
    await column.hover()
    await page.mouse.wheel(0, 300)
    await expect.poll(() => column.evaluate((el) => el.scrollTop), selector).toBeGreaterThan(0)

    // Keyboard: a real focusable control inside the column takes focus, and PageDown scrolls that column.
    await column.evaluate((el) => { (el as HTMLElement).scrollTop = 0 })
    const control = column.locator('button:visible').first()
    await control.focus()
    const focusInside = await page.evaluate((sel) => !!document.activeElement && !!document.querySelector(sel)?.contains(document.activeElement), selector)
    expect(focusInside, selector).toBe(true)
    await page.keyboard.press('PageDown')
    await expect.poll(() => column.evaluate((el) => el.scrollTop), selector).toBeGreaterThan(0)
  }
})
