import type { Locator } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { blockTiles, LOAD, MAP_SPEC_TIMEOUT } from './fixtures/phone'
import { type Change, FakeSyncServer, serveSync } from './fixtures/syncServer'

// With the sync panel above the trip page (open or hidden) the floating AI buttons stay on screen, above the tab bar
// and not covered by the day sheet (rumbo-vsk.160).
const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: null, end_date: null, travel_style: 'road_trip', vehicle_profile: 'car',
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null, cover_image_url: null,
  version: 1, created_at: NOW, updated_at: NOW,
}

/** The centre of the element is on top (nothing, not the sheet, the tab bar or the panel, covers it) and the element is on screen. */
async function exposed(locator: Locator, height: number) {
  return locator.evaluate((el, h) => {
    const r = el.getBoundingClientRect()
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return { onTop: !!hit && el.contains(hit), inView: r.top >= 0 && r.bottom <= h, bottom: r.bottom, top: r.top }
  }, height)
}

for (const size of [{ width: 375, height: 667 }, { width: 390, height: 844 }]) {
  test(`the AI buttons stay reachable with the sync panel open and hidden at ${size.width}x${size.height}`, async ({ page, context, api }) => {
    test.setTimeout(MAP_SPEC_TIMEOUT)
    await page.setViewportSize(size)
    api.signedIn()
    await blockTiles(page)
    const server = new FakeSyncServer({ trip, role: 'owner' })
    server.addDay('d1', TRIP_ID, 0)
    serveSync(api, server)
    // A note for a day that is gone is refused, which keeps its text in the panel.
    api.mock('POST', '/api/sync', {
      respond: (request) => {
        const { changes } = request.postDataJSON() as { changes: Change[] }
        server.pushes.push(changes)
        return { results: changes.map((c) => ({ table: c.table, id: c.id, status: 'rejected', code: 'not_found' })) }
      },
    })
    api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
    api.mock('GET', `/api/trips/${TRIP_ID}/days/d1/photos`, { body: [] })
    api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }] })
    api.mock('GET', '/api/ai-settings', {
      body: { active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid', hint: null, base_url: null, model: null }] },
    })
    api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [] })
    api.mock('GET', `/api/trips/${TRIP_ID}/planner-runs`, { body: [] })

    await page.goto(`/trips/${TRIP_ID}`)
    await page.getByRole('button', { name: 'Day 1', exact: true }).click({ timeout: LOAD })
    await page.getByRole('button', { name: 'More for this day' }).click()
    const note = page.getByLabel('Your note for this day')
    await expect(note).toBeVisible()
    await context.setOffline(true)
    await note.fill('Dinner by the harbour.')
    await expect(page.getByText('Saved on this device')).toBeVisible()
    Object.assign(server.days[0], { deleted_at: NOW, version: 2 })
    await context.setOffline(false)
    const panel = page.getByRole('region', { name: 'Sync problems' })
    await expect(panel).toContainText('was not saved', { timeout: LOAD })

    const sparkle = page.getByRole('button', { name: 'Ask the assistant' })
    const planner = page.getByRole('button', { name: 'Draft an itinerary' })
    const tabBar = page.locator('.tab-bar')
    const check = async () => {
      const barTop = (await tabBar.boundingBox())!.y
      for (const button of [sparkle, planner]) {
        await expect(button).toBeVisible()
        const state = await exposed(button, size.height)
        expect(state.onTop, 'nothing covers the button').toBe(true)
        expect(state.inView, 'the button is on screen').toBe(true)
        expect(state.bottom, 'above the tab bar').toBeLessThan(barTop)
      }
      const panelBox = (await panel.boundingBox())!
      expect((await sparkle.boundingBox())!.y, 'below the panel').toBeGreaterThanOrEqual(panelBox.y + panelBox.height - 1)
    }

    await check()
    await planner.click()
    await expect(page.getByRole('heading', { name: 'AI draft' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('heading', { name: 'AI draft' })).toBeHidden()
    await sparkle.click()
    await expect(page.getByRole('region', { name: 'Assistant' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('region', { name: 'Assistant' })).toBeHidden()

    await panel.getByRole('button', { name: 'Hide' }).click()
    await expect.poll(async () => (await panel.boundingBox())!.height).toBeLessThan(100)
    await check()
    await sparkle.click()
    await expect(page.getByRole('region', { name: 'Assistant' })).toBeVisible()
  })
}

