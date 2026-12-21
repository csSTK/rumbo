import type { Page } from '@playwright/test'
import { type ApiMock, expect, test } from './fixtures/api'
import { layoutProblems } from './fixtures/layoutOverflow'
import { LOAD, MAP_SPEC_TIMEOUT } from './fixtures/phone'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'
import { blockTiles, withoutWebGL } from './fixtures/tiles'

// French strings are the longest of the UI languages: on a 390 px phone no label may overflow its button, tab or chip,
// no two controls of one row may overlap and the page may not scroll sideways.
test.use({ timezoneId: 'Europe/Lisbon' })

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const me = { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'fr', theme: 'system' }
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: '2027-07-12', end_date: '2027-07-14', travel_style: 'road_trip',
  vehicle_profile: 'car', max_drive_minutes_per_day: 300, ev_range_km: null, daily_budget_minor: 6000,
  daily_budget_currency: 'EUR', cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

function backend(api: ApiMock) {
  api.signedIn()
  api.mock('GET', '/api/auth/me', { body: me })
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addDay('d2', TRIP_ID, 1)
  server.addDay('d3', TRIP_ID, 2)
  server.addPlace('p1', 'Lisbonne', -9.14, 38.72)
  server.addPlace('p2', 'Sintra', -9.38, 38.8)
  server.addPlace('p3', 'Cascais', -9.42, 38.7)
  server.addStop('s1', 'd1', 0, 'p1', { planned_arrival: '09:00:00' })
  server.addStop('s2', 'd2', 0, 'p2', { planned_arrival: '09:30:00' })
  server.addStop('s3', 'd2', 1, 'p3', { planned_arrival: '12:30:00' })
  server.addBooking('b1', TRIP_ID, { type: 'accommodation', provider: 'Hôtel Soleil', starts_at: '2027-07-13T14:00:00Z', ends_at: '2027-07-15T10:00:00Z', price_minor: 24000, price_currency: 'EUR' })
  server.addBooking('b2', TRIP_ID, { type: 'flight', provider: 'TAP Air Portugal', starts_at: '2027-07-12T07:00:00Z', ends_at: '2027-07-12T09:30:00Z' })
  server.addBooking('b3', TRIP_ID, { type: 'train', provider: 'Comboios de Portugal', starts_at: '2027-07-14T07:00:00Z', ends_at: '2027-07-14T09:30:00Z' })
  const categories = ['food', 'lodging', 'fuel', 'transport', 'activities']
  categories.forEach((category, i) => {
    server.expenses.push({
      id: `x${i}`, version: 1, trip_id: TRIP_ID, day_id: 'd2', booking_id: null, paid_by_user_id: 'u1',
      category, amount_minor: 2500 + i * 700, currency: 'EUR', amount_trip_minor: 2500 + i * 700, fx_rate: '1',
      spent_on: '2027-07-13', note: `Dépense ${i}`, split_method: 'none', shares: [],
      created_at: NOW, updated_at: NOW, deleted_at: null,
    })
  })
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('POST', `/api/trips/${TRIP_ID}/legs/recompute`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }] })
  api.mock('GET', `/api/trips/${TRIP_ID}/invites`, { body: [] })
  api.mock('GET', '/api/documents', { body: [] })
  api.mock('GET', '/api/ai-settings', {
    body: { active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid', hint: null, base_url: null, model: null }] },
  })
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/planner-runs`, { body: [] })
}

/** The map canvas and its controls are third-party; everything else is ours. */
const IGNORE = '.maplibregl-map'

async function expectFits(page: Page) {
  await page.evaluate(() => document.fonts.ready)
  expect(await layoutProblems(page, { ignore: IGNORE })).toEqual([])
}

async function toSnap(page: Page, snap: string) {
  const sheet = page.getByRole('region', { name: 'Plan du jour' })
  for (let i = 0; i < 4 && (await sheet.getAttribute('data-snap')) !== snap; i++) {
    await sheet.getByRole('button', { name: 'Redimensionner le panneau' }).focus()
    await page.keyboard.press((await sheet.getAttribute('data-snap')) === 'full' || snap === 'peek' ? 'ArrowDown' : 'ArrowUp')
  }
  await expect(sheet).toHaveAttribute('data-snap', snap)
}

test.describe('French phone layout', () => {
  test.describe.configure({ timeout: MAP_SPEC_TIMEOUT })

  test.beforeEach(async ({ page, api }) => {
    backend(api)
    await blockTiles(page)
    await withoutWebGL(page)
  })

  test('Today fits', async ({ page }) => {
    await page.clock.setFixedTime('2027-07-13T08:00:00Z') // Lisbon 09:00, day 2
    await page.goto(`/trips/${TRIP_ID}/today`, { timeout: LOAD, waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('heading', { name: /Jour 2/ })).toBeVisible({ timeout: LOAD })
    await expectFits(page)
  })

  for (const snap of ['half', 'full']) {
    test(`the day view fits at the ${snap} detent`, async ({ page }) => {
      await page.clock.setFixedTime('2026-11-09T10:00:00Z') // before the trip: the plan view, not Today
      await page.goto(`/trips/${TRIP_ID}`, { timeout: LOAD, waitUntil: 'domcontentloaded' })
      const sheet = page.getByRole('region', { name: 'Plan du jour' })
      await sheet.getByRole('button', { name: 'Jour 2', exact: true }).click({ timeout: LOAD })
      await expect(page.getByRole('list', { name: 'Chronologie du jour 2' })).toBeVisible()
      await toSnap(page, snap)
      await expectFits(page)
    })
  }

  test('the budget fits', async ({ page }) => {
    await page.clock.setFixedTime('2026-11-09T10:00:00Z')
    await page.goto(`/trips/${TRIP_ID}/budget`, { timeout: LOAD, waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('heading', { level: 1, name: 'Budget' })).toBeVisible({ timeout: LOAD })
    await expect(page.getByText('Dépense 0')).toBeVisible()
    await expectFits(page)
  })

  test('the bookings fit', async ({ page }) => {
    await page.clock.setFixedTime('2026-11-09T10:00:00Z')
    await page.goto(`/trips/${TRIP_ID}/bookings`, { timeout: LOAD, waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('heading', { level: 1, name: 'Réservations' })).toBeVisible({ timeout: LOAD })
    await expect(page.getByText('Hôtel Soleil')).toBeVisible()
    await expectFits(page)
  })

  test('the settings fit', async ({ page }) => {
    await page.goto('/settings', { timeout: LOAD, waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('heading', { level: 1, name: 'Réglages' })).toBeVisible({ timeout: LOAD })
    await expectFits(page)
  })

  test('the trip overflow menu fits', async ({ page }) => {
    await page.clock.setFixedTime('2026-11-09T10:00:00Z')
    await page.goto(`/trips/${TRIP_ID}`, { timeout: LOAD, waitUntil: 'domcontentloaded' })
    await page.getByRole('button', { name: 'Plus', exact: true }).click({ timeout: LOAD })
    await expect(page.locator('.trip-overflow__panel:not([hidden])')).toBeVisible()
    await expectFits(page)
  })

  test('the add expense sheet fits', async ({ page }) => {
    await page.clock.setFixedTime('2026-11-09T10:00:00Z')
    await page.goto(`/trips/${TRIP_ID}/budget`, { timeout: LOAD, waitUntil: 'domcontentloaded' })
    await page.getByRole('button', { name: 'Ajouter une dépense' }).first().click({ timeout: LOAD })
    await expect(page.getByRole('dialog')).toBeVisible()
    await expectFits(page)
  })

  test('the add booking form fits', async ({ page }) => {
    await page.clock.setFixedTime('2026-11-09T10:00:00Z')
    await page.goto(`/trips/${TRIP_ID}/bookings`, { timeout: LOAD, waitUntil: 'domcontentloaded' })
    await page.getByRole('link', { name: 'Ajouter une réservation' }).or(page.getByRole('button', { name: 'Ajouter une réservation' })).first().click({ timeout: LOAD })
    await expect(page.getByRole('heading', { level: 1, name: 'Nouvelle réservation' })).toBeVisible({ timeout: LOAD })
    await expectFits(page)
  })
})

// The primary Home button is one line in every UI language, also on the narrowest phones.
const CTA = { en: 'Plan a new trip', de: 'Reise planen', fr: 'Planifier un voyage', es: 'Planificar un viaje' }
for (const [locale, label] of Object.entries(CTA)) {
  for (const width of [375, 320]) {
    test(`the Home button is one line in ${locale} at ${width} px`, async ({ page, api }) => {
      await page.setViewportSize({ width, height: 700 })
      api.signedIn()
      api.mock('GET', '/api/auth/me', { body: { ...me, locale } })
      await page.goto('/', { timeout: LOAD, waitUntil: 'domcontentloaded' })
      const button = page.getByRole('button', { name: label, exact: true })
      await expect(button).toBeVisible({ timeout: LOAD })
      await page.evaluate(() => document.fonts.ready)
      const m = await button.evaluate((el) => {
        const r = el.getBoundingClientRect()
        const touch = parseFloat(getComputedStyle(el).minHeight)
        return { w: Math.round(r.width), h: r.height, left: r.left, right: r.right, touch, fits: el.scrollWidth <= el.clientWidth, vw: window.innerWidth }
      })
      expect(m.fits).toBe(true)
      expect(m.h).toBeLessThan(m.touch * 1.5)
      expect(m.left).toBeGreaterThanOrEqual(0)
      expect(m.right).toBeLessThanOrEqual(m.vw)
    })
  }
}
