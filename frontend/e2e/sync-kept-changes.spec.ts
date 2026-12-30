import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { type Change, FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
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

async function openDay(page: Page) {
  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Day 1', exact: true }).click()
  await page.getByRole('button', { name: 'More for this day' }).click()
}

test('a kept text refused for a temporary reason can be tried again until the server accepts it', async ({ page, context, api }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  serveSync(api, server)
  let accept = false
  api.mock('POST', '/api/sync', {
    respond: (request) => {
      const { changes } = request.postDataJSON() as { changes: Change[] }
      if (accept) return server.push(changes)
      return { results: changes.map((c) => ({ table: c.table, id: c.id, status: 'rejected', code: 'FX_RATE_UNAVAILABLE' })) }
    },
  })
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/days/d1/photos`, { body: [] })

  await openDay(page)
  const note = page.getByLabel('Your note for this day')
  await context.setOffline(true)
  await note.fill('Dinner at the harbour')
  await expect(page.getByText('Saved on this device')).toBeVisible()
  await context.setOffline(false)

  const panel = page.getByRole('region', { name: 'Sync problems' })
  const kept = panel.getByRole('group', { name: 'Unsaved text' })
  await expect(kept).toHaveText('Dinner at the harbour')
  const tryAgain = panel.getByRole('button', { name: 'Try again' })
  await expect(tryAgain).toBeVisible()

  // Refused again: the text stays, the line says so and the focus stays on the button.
  await tryAgain.click()
  await expect(panel.getByText('Still not possible, try again later.')).toBeVisible()
  await expect(kept).toHaveText('Dinner at the harbour')
  await expect(tryAgain).toBeFocused()

  // Accepted: the kept text leaves the panel and the server has the note.
  accept = true
  await tryAgain.click()
  await expect(panel).toBeHidden()
  await expect.poll(() => server.journal_entries.map((e) => e.text)).toEqual(['Dinner at the harbour'])
})

test.describe('a private note written on a second device for a target that already has the author\'s note', () => {
  const existing = {
    id: 'n-old', version: 4, trip_id: TRIP_ID, day_id: 'd1', stop_id: null, author_user_id: 'u1',
    text: 'From the phone', created_at: NOW, updated_at: NOW, deleted_at: null,
  }

  async function clash(page: Page, context: import('@playwright/test').BrowserContext, api: Parameters<Parameters<typeof test>[2]>[0]['api']) {
    await page.setViewportSize({ width: 390, height: 844 })
    api.signedIn()
    await blockTiles(page)
    const server = new FakeSyncServer({ trip, role: 'owner' })
    server.addDay('d1', TRIP_ID, 0)
    serveSync(api, server)
    const pushes: Change[][] = []
    api.mock('POST', '/api/sync', {
      respond: (request) => {
        const { changes } = request.postDataJSON() as { changes: Change[] }
        pushes.push(changes)
        const [first] = changes
        if (first.table === 'private_notes' && first.id !== existing.id) {
          return { results: [{ table: 'private_notes', id: first.id, status: 'conflict', row: existing }] }
        }
        if (first.table === 'private_notes') {
          server.private_notes = [{ ...existing, version: 5, text: String(first.data.text) }]
          return { results: [{ table: 'private_notes', id: first.id, status: 'applied', row: server.private_notes[0] }] }
        }
        return server.push(changes)
      },
    })
    api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
    api.mock('GET', `/api/trips/${TRIP_ID}/days/d1/photos`, { body: [] })
    await openDay(page)
    const box = page.getByRole('textbox', { name: 'My private note' }).first()
    await context.setOffline(true)
    await box.fill('From the laptop')
    await expect(page.getByText('Saved on this device').first()).toBeVisible()
    await context.setOffline(false)
    const panel = page.getByRole('region', { name: 'Sync problems' })
    await expect(panel).toContainText('From the phone')
    await expect(panel).toContainText('From the laptop')
    return { panel, pushes, server }
  }

  test('keep mine sends the typed text as an update of the existing note', async ({ page, context, api }) => {
    const { panel, pushes } = await clash(page, context, api)
    await panel.getByRole('button', { name: 'Keep mine' }).click()
    await expect(panel).toBeHidden()
    await expect.poll(() => pushes.flat().filter((c) => c.table === 'private_notes').at(-1)).toMatchObject({ id: 'n-old', base_version: 4, data: { text: 'From the laptop' } })
  })

  test('keep theirs keeps the existing note and sends nothing more', async ({ page, context, api }) => {
    const { panel, pushes } = await clash(page, context, api)
    const before = pushes.length
    await panel.getByRole('button', { name: 'Keep theirs' }).click()
    await expect(panel).toBeHidden()
    expect(pushes).toHaveLength(before)
    await expect(page.getByRole('textbox', { name: 'My private note' }).first()).toHaveValue('From the phone')
  })
})
