import type { Locator, Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'

const trip = {
  id: TRIP_ID,
  title: 'Portugal',
  start_date: null,
  end_date: null,
  travel_style: 'road_trip',
  vehicle_profile: 'car',
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
}

const PROBLEMS = 'Problèmes de synchronisation'

/**
 * Puts every kind of row of the sync panel on screen: a conflict row, a held deletion, a held
 * change and a refused booking expense (the one with the long "open booking" link button).
 */
async function seedPanel(page: Page) {
  await page.evaluate(
    async ([tripId]) => {
      // The app's own module instances (served by Vite), so Dexie live queries and the error store see the writes.
      const dbModule = '/src/shared/offline/db.ts'
      const stateModule = '/src/shared/offline/syncState.ts'
      const { db } = await import(/* @vite-ignore */ dbModule)
      const { addSyncErrors } = await import(/* @vite-ignore */ stateModule)
      const now = '2026-11-09T10:00:00Z'
      await db.bookings.put({ id: 'b1', trip_id: tripId, version: 1, type: 'accommodation', provider: 'Pousada de Lisboa', created_at: now, updated_at: now, deleted_at: null })
      await db.outbox.bulkPut([
        { key: 'stops:s1', table: 'stops', id: 's1', base_version: 1, deleted: false, rev: 1, data: { notes: 'Mine' }, conflict: { row: { id: 's1', version: 9, notes: 'Theirs' } } },
        { key: 'stops:s2', table: 'stops', id: 's2', base_version: 1, deleted: true, rev: 1, data: {}, quarantined: true, heldByRefusal: true, after: ['days:d1'] },
        { key: 'stops:s3', table: 'stops', id: 's3', base_version: 1, deleted: false, rev: 1, data: { notes: 'x' }, quarantined: true },
      ])
      addSyncErrors([{ table: 'expenses', id: 'e1', code: 'booking_expense_exists', bookingId: 'b1', tripId }])
    },
    [TRIP_ID],
  )
}

/*
 * Measured at 360 and 320 px in en, de, es and fr (rumbo-zmi.331): nothing overflows, every button is 44 px high on one
 * line. The tightest case is fr at 320 px, which is the one kept here: "Fermer" + "Abandonner la modification" leave
 * 18 px and 17 px to the panel edges, "Fermer" + "Ouvrir la réservation" 67 px, the confirm "Annuler" + "Abandonner" 110 px.
 */

/** Everything inside the panel stays inside it, nothing scrolls sideways and buttons keep their touch height. */
async function measure(panel: Locator) {
  return panel.evaluate((el) => {
    const box = el.getBoundingClientRect()
    const buttons = [...el.querySelectorAll<HTMLElement>('button, a')].map((b) => {
      const r = b.getBoundingClientRect()
      const range = document.createRange()
      range.selectNodeContents(b)
      const lines = new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size
      return { text: b.textContent ?? '', left: r.left - box.left, right: box.right - r.right, height: r.height, lines, clipped: b.scrollWidth > b.clientWidth }
    })
    return { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, viewport: document.documentElement.clientWidth, docScroll: document.documentElement.scrollWidth, buttons }
  })
}

test('the sync panel keeps its longest button pairs inside at 320 px in fr', async ({ page, api }) => {
  await page.setViewportSize({ width: 320, height: 700 })
  api.signedIn()
  api.mock('GET', '/api/auth/me', {
    body: { id: 'u1', email: 'ada@example.com', display_name: '', home_currency: 'EUR', locale: 'fr', theme: 'system' },
  })
  const server = new FakeSyncServer({ trip, role: 'owner' })
  api.mock('GET', '/api/sync', { respond: () => server.pull() })
  api.mock('POST', '/api/sync', { respond: () => ({ results: [] }) })
  await page.goto('/')
  await expect(page.locator('button').first()).toBeVisible({ timeout: 20_000 })
  await seedPanel(page)
  const panel = page.getByRole('region', { name: PROBLEMS })
  await expect(panel.getByRole('listitem')).toHaveCount(4, { timeout: 15_000 })

  const check = async (label: string) => {
    const m = await measure(panel)
    test.info().annotations.push({ type: `${label} fr 320`, description: JSON.stringify(m.buttons.map((b) => [b.text, Math.round(b.height), Math.round(b.left), Math.round(b.right), b.lines])) })
    expect(m.scrollWidth, `${label}: panel scrolls sideways`).toBeLessThanOrEqual(m.clientWidth)
    expect(m.docScroll, `${label}: page scrolls sideways`).toBeLessThanOrEqual(m.viewport)
    for (const b of m.buttons) {
      expect(b.left, `${label}: "${b.text}" leaves the panel on the left`).toBeGreaterThanOrEqual(0)
      expect(b.right, `${label}: "${b.text}" leaves the panel on the right`).toBeGreaterThanOrEqual(0)
      // Sub-pixel layout can report 43.99997 for a 44 px control.
      expect(Math.round(b.height), `${label}: "${b.text}" is lower than 44 px`).toBeGreaterThanOrEqual(44)
      expect(b.clipped, `${label}: "${b.text}" is clipped`).toBe(false)
      expect(b.lines, `${label}: "${b.text}" wraps onto several lines`).toBeLessThanOrEqual(1)
    }
  }
  await check('rows')
  // The discard confirm swaps the held change's buttons for Cancel / Discard.
  const held = panel.getByRole('listitem').nth(2)
  await held.getByRole('button').nth(1).click()
  await expect(held.getByRole('button')).toHaveCount(2)
  await check('confirm')
})
