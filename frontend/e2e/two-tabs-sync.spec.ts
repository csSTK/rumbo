import type { BrowserContext, Page } from '@playwright/test'

import { expect, test } from './fixtures/api'
import { FakeSyncServer, type Change } from './fixtures/syncServer'

// Two tabs of one browser share the IndexedDB outbox. The /api is routed on the context here (the `api`
// fixture only covers one page), so both tabs talk to the same fake server.

const TRIP_ID = '11111111-1111-4111-8111-111111111111'

const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: null, end_date: null, travel_style: 'road_trip', vehicle_profile: 'car',
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null, cover_image_url: null,
}

async function backend(context: BrowserContext) {
  const server = new FakeSyncServer({ trip })
  const unmocked: string[] = []
  const pushing = { count: 0 }
  const bodies: Record<string, unknown> = {
    'GET /api/auth/me': { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' },
    'GET /api/auth/config': { dev_login: false, transit_plans: false, transit_sources_url: '' },
    'GET /api/ai-settings': { active_provider: null, providers: [] },
    'GET /api/trips': [],
    'GET /api/invites': [],
    'GET /api/notifications': { items: [], unread_count: 0, has_more: false },
    [`GET /api/trips/${TRIP_ID}/members`]: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }],
    [`GET /api/trips/${TRIP_ID}/feasibility`]: [],
    [`GET /api/trips/${TRIP_ID}/planner-runs`]: [],
  }
  await context.route((url) => url.pathname.startsWith('/api/'), async (route) => {
    const request = route.request()
    const key = `${request.method()} ${new URL(request.url()).pathname}`
    if (key === 'GET /api/sync') return route.fulfill({ json: server.pull() })
    if (key === 'POST /api/sync') {
      const result = server.push((request.postDataJSON() as { changes: Change[] }).changes)
      // Slow answers, so two tabs pushing at once would overlap.
      pushing.count += 1
      await new Promise((resolve) => setTimeout(resolve, 500))
      await route.fulfill({ json: result })
      pushing.count -= 1
      return
    }
    if (key in bodies) return route.fulfill({ json: bodies[key] })
    unmocked.push(key)
    return route.fulfill({ status: 501, json: { code: 'unmocked', message: key } })
  })
  return { server, unmocked, pushing }
}

const openPacking = async (page: Page) => {
  await page.goto(`/trips/${TRIP_ID}/checklist`)
  await expect(page.getByRole('heading', { name: 'Packing list' })).toBeVisible()
}

/** Changes still queued in the database both tabs share. */
const queued = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const open = indexedDB.open('rumbo')
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
          const count = open.result.transaction('outbox').objectStore('outbox').count()
          count.onsuccess = () => {
            open.result.close()
            resolve(count.result)
          }
        }
      }),
  )

const ITEMS = ['Torch', 'Tent', 'Towel']

for (const webLocks of [true, false]) {
  test(`items added offline with two tabs open survive the reconnect ${webLocks ? 'with' : 'without'} Web Locks`, async ({ context, page }) => {
    if (!webLocks) {
      await context.addInitScript(() => Object.defineProperty(Navigator.prototype, 'locks', { get: () => undefined }))
    }
    const { server, unmocked, pushing } = await backend(context)
    const other = await context.newPage()
    await openPacking(page)
    await openPacking(other)

    await context.setOffline(true)
    for (const title of ITEMS) {
      await page.getByLabel('New item').fill(title)
      await page.getByRole('button', { name: 'Add item' }).click()
      await expect(other.getByRole('checkbox', { name: title })).toBeVisible()
    }
    expect(server.pushes).toHaveLength(0)
    await context.setOffline(false)

    const live = () => server.checklist_items.filter((i) => !i.deleted_at).map((i) => i.title).sort()
    await expect.poll(live).toEqual([...ITEMS].sort())
    // Both tabs are done: every push answered and nothing left on the shared queue.
    await expect.poll(async () => pushing.count + (await queued(page))).toBe(0)
    await page.reload()
    for (const title of ITEMS) {
      await expect(page.getByRole('checkbox', { name: title })).toBeVisible()
      await expect(other.getByRole('checkbox', { name: title })).toBeVisible()
    }
    expect(server.pushes.flat().filter((c) => c.deleted)).toEqual([])
    expect(live()).toEqual([...ITEMS].sort())
    for (const tab of [page, other]) await expect(tab.locator('.sync-warning')).toHaveCount(0)
    // With Web Locks only one tab pushes the offline creates; without them both do, which is the dangerous case.
    const creates = server.pushes.flat().filter((c) => c.base_version === null).length
    if (webLocks) expect(creates).toBe(ITEMS.length)
    else expect(creates).toBeGreaterThan(ITEMS.length)
    expect(unmocked, 'API calls without a mock').toEqual([])
  })
}
