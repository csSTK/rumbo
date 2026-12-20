import type { Page } from '@playwright/test'
import { expect, type ApiMock } from './api'
import { FakeSyncServer } from './syncServer'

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

/**
 * Shows a sync conflict panel on the trip page, opens the shared Sheet (the notifications sheet) and asserts
 * via elementFromPoint that the panel and its Keep mine / Keep theirs buttons stay reachable, with the
 * sheet starting below the panel.
 */
export async function syncPanelStaysReachableUnderSheet(page: Page, api: ApiMock) {
  api.signedIn()
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({
          json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 },
        })
      : route.fulfill({ status: 200, body: '' }),
  )
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
  server.addStop('s1', 'd1', 0, 'p-s1')
  server.legs = []
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, {
    body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }],
  })
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', '/api/notifications', { body: { items: [], unread_count: 0 } })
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

  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await sheet.getByRole('button', { name: 'Details for Lisbon' }).click()
  await sheet.getByRole('button', { name: 'Edit' }).click()
  await sheet.getByLabel('Notes').fill('My note')
  await sheet.getByRole('button', { name: 'Save' }).click()

  const panel = page.getByRole('region', { name: 'Sync problems' })
  await expect(panel).toContainText('Their note')

  await page.getByRole('link', { name: 'All trips' }).first().click()
  await page.getByRole('button', { name: /^Notifications/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Notifications' })
  await expect(dialog).toBeVisible()
  // Let the slide-in finish: mid-animation the sheet is partly off screen.
  await dialog.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)))

  const reachable = (locator: ReturnType<Page['locator']>) =>
    locator.evaluate((el) => {
      const r = el.getBoundingClientRect()
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return !!hit && el.contains(hit)
    })
  expect(await reachable(panel), 'panel not covered by the sheet backdrop').toBe(true)
  expect(await reachable(panel.getByRole('button', { name: 'Keep mine' }))).toBe(true)
  const keepTheirs = panel.getByRole('button', { name: 'Keep theirs' })
  expect(await reachable(keepTheirs)).toBe(true)
  const [p, d] = await Promise.all([panel.boundingBox(), dialog.boundingBox()])
  expect(d!.y).toBeGreaterThanOrEqual(p!.y + p!.height - 1)

  await keepTheirs.click()
  await expect(panel).toHaveCount(0)
}
