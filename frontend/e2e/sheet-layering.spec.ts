import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

test.use({ viewport: { width: 1280, height: 800 } })

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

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
  version: 1,
  created_at: NOW,
  updated_at: NOW,
}

function backend(api: Parameters<typeof serveSync>[0]) {
  api.signedIn()
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, {
    body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }],
  })
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', '/api/auth/me', {
    body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' },
  })
  api.mock('GET', '/api/ai-settings', {
    body: { active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid' }] },
  })
}

/** True when the topmost element at the viewport corners and centre is the dialog's backdrop or inside the dialog. */
async function topmostAtPoints(page: Page, name: string) {
  return page.evaluate((label) => {
    const dialog = document.querySelector(`[role="dialog"][aria-label="${label}"]`)
    const backdrop = dialog?.parentElement
    if (!dialog || !backdrop) return ['no dialog']
    const w = window.innerWidth
    const h = window.innerHeight
    const points = [[2, 2], [w - 3, 2], [2, h - 3], [w - 3, h - 3], [w / 2, h / 2]]
    return points
      .map(([x, y]) => document.elementFromPoint(x, y))
      .map((el) => (el && (el === backdrop || dialog.contains(el)) ? 'ok' : (el?.className ?? 'none').toString()))
  }, name)
}

for (const [route, button, dialogName] of [
  ['budget', 'Add expense', 'Add expense'],
  ['checklist', 'Suggest items', 'Suggest items'],
] as const) {
  test(`the ${dialogName} backdrop is topmost at the corners and centre on desktop`, async ({ page, api }) => {
    backend(api)
    await page.goto(`/trips/${TRIP_ID}/${route}`)
    await page.getByRole('button', { name: button }).click()
    await expect(page.getByRole('dialog', { name: dialogName })).toBeVisible()
    expect(await topmostAtPoints(page, dialogName)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok'])
  })
}
