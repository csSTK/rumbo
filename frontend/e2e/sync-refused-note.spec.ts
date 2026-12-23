import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { type Change, FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const NOTE = `Long walk along the cliffs.\n${'Dinner by the harbour.\n'.repeat(200)}The end.`
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: null, end_date: null, travel_style: 'road_trip',
  vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW,
}

const blockTiles = (page: Page) =>
  page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 } })
      : route.fulfill({ status: 200, body: '' }),
  )

test('a journal note written offline for a day someone else deleted stays readable until discarded', async ({ page, context, api }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  serveSync(api, server)
  // Like the backend: a note for a day that is gone is refused.
  api.mock('POST', '/api/sync', {
    respond: (request) => {
      const { changes } = request.postDataJSON() as { changes: Change[] }
      server.pushes.push(changes)
      return { results: changes.map((c) => ({ table: c.table, id: c.id, status: 'rejected', code: 'not_found' })) }
    },
  })
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/days/d1/photos`, { body: [] })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Day 1', exact: true }).click()
  await page.getByRole('button', { name: 'More for this day' }).click()
  const note = page.getByLabel('Your note for this day')
  await expect(note).toBeVisible()

  await context.setOffline(true)
  await note.fill(NOTE)
  await expect(page.getByText('Saved on this device')).toBeVisible()
  Object.assign(server.days[0], { deleted_at: NOW, version: 2 })
  await context.setOffline(false)

  const panel = page.getByRole('region', { name: 'Sync problems' })
  const kept = panel.getByRole('group', { name: 'Unsaved text' })
  await expect(panel).toContainText('A change (journal entry) was not saved')
  await expect(kept).toHaveText(NOTE, { useInnerText: true })
  await page.reload()
  await expect(kept).toHaveText(NOTE, { useInnerText: true })
  expect(server.pushes).toHaveLength(1)

  await panel.getByRole('button', { name: 'Copy' }).click()
  await expect(panel.getByRole('status')).toHaveText('Copied')
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(NOTE)

  // With the kept row open, a sheet below the panel keeps a usable height: what the panel's 40dvh leaves
  // of the sheet's 92dvh, less the panel margins and the tab bar (about 130 px).
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }] })
  await page.goto(`/trips/${TRIP_ID}/budget`)
  await expect(kept).toBeVisible()
  await page.getByRole('button', { name: 'Add expense' }).click()
  const sheet = page.getByRole('dialog', { name: 'Add expense' })
  await expect(sheet.getByRole('button', { name: 'Save expense' })).toBeAttached()
  expect((await sheet.boundingBox())!.height).toBeGreaterThan(844 * (0.92 - 0.4) - 130)
  await page.keyboard.press('Escape')
  await expect(sheet).toBeHidden()

  // The whole text opens on demand and can be read to its last line.
  const showAll = panel.getByRole('button', { name: 'Show all' })
  await showAll.click()
  const full = page.getByRole('dialog', { name: 'Unsaved text' })
  const body = full.getByTestId('kept-full-text')
  await expect(body).toHaveText(NOTE, { useInnerText: true })
  // Much longer than the sheet: it opens at its top, on the title, with Close and Copy already in view.
  expect(await full.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(844)
  await expect(full.getByRole('heading', { name: 'Unsaved text' })).toBeFocused()
  expect(await full.evaluate((el) => el.scrollTop)).toBe(0)
  await expect(full.getByRole('button', { name: 'Close' })).toBeInViewport()
  await expect(full.getByRole('button', { name: 'Copy' })).toBeInViewport()
  expect(await body.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1)
  await full.getByRole('button', { name: 'Copy' }).click()
  await expect(full.getByRole('status')).toHaveText('Copied')
  await page.keyboard.press('Escape')
  await expect(full).toBeHidden()
  await expect(showAll).toBeFocused()
  await showAll.click()
  await expect(full).toBeVisible()
  await page.goBack()
  await expect(full).toBeHidden()
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}/budget$`))
  await page.goto(`/trips/${TRIP_ID}`)

  // Neither open nor hidden can the panel be scrolled over the trip header: the trip screen takes only
  // the height the panel leaves.
  const header = page.getByRole('button', { name: 'More', exact: true }).first()
  const bottom = async () => { const b = (await panel.boundingBox())!; return b.y + b.height }
  const scrollToEnd = () => page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
  const headerClearance = async () => (await header.boundingBox())!.y - (await bottom())
  await expect(panel.getByRole('button', { name: 'Hide' })).toBeVisible()
  await expect(header).toBeVisible()
  // The day sheet stays on the screen below the panel, not pushed past its bottom edge.
  const daySheet = page.getByRole('region', { name: 'Day plan' })
  await expect.poll(async () => { const b = (await daySheet.boundingBox())!; return b.y + b.height }).toBeLessThanOrEqual(844)
  await scrollToEnd()
  await expect.poll(headerClearance).toBeGreaterThanOrEqual(0)

  // Hidden, the text stays one tap away and the app is not covered.
  await panel.getByRole('button', { name: 'Hide' }).click()
  await expect(kept).toBeHidden()
  expect((await panel.boundingBox())!.height).toBeLessThan(100)
  // The trip header moves up with it and stays below.
  await scrollToEnd()
  await expect.poll(headerClearance).toBeGreaterThanOrEqual(0)
  await panel.getByRole('button', { name: '1 unsaved text' }).click()
  await expect(kept).toHaveText(NOTE, { useInnerText: true })

  // The smallest phone and the longest wording: Copy and Show all are in view without scrolling the panel, and the
  // whole text has the screen's height to open in.
  await page.setViewportSize({ width: 375, height: 667 })
  api.mock('GET', '/api/auth/me', { body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'de', theme: 'system' } })
  await page.reload()
  const german = page.getByRole('region', { name: 'Synchronisierungsprobleme' })
  for (const name of ['Kopieren', 'Alles anzeigen']) {
    await expect(german.getByRole('button', { name })).toBeInViewport({ ratio: 1 })
  }
  expect(await german.evaluate((el) => el.scrollTop)).toBe(0)
  await german.getByRole('button', { name: 'Alles anzeigen' }).click()
  const whole = page.getByRole('dialog', { name: 'Nicht gespeicherter Text' })
  await expect.poll(async () => (await whole.boundingBox())!.height).toBeGreaterThan(667 * 0.9)
  await whole.getByRole('button', { name: 'Schließen' }).click()
  await expect(whole).toBeHidden()
  api.signedIn()
  await page.reload()

  await panel.getByRole('button', { name: 'Discard' }).click()
  await expect(panel).toContainText('Discard this journal entry?')
  await panel.getByRole('button', { name: 'Discard' }).click()
  await expect(panel).toBeHidden()
  await page.reload()
  await expect(page.getByRole('button', { name: 'More', exact: true }).first()).toBeVisible()
  await expect(panel).toBeHidden()
})
