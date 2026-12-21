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

const TILEJSON = {
  tilejson: '3.0.0',
  tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'],
  minzoom: 0,
  maxzoom: 14,
}

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: TILEJSON })
      : route.fulfill({ status: 200, body: '' }),
  )
}

/** True when the element is the topmost thing at its own centre, i.e. nothing is painted over it. */
const reachable = (locator: Locator) =>
  locator.evaluate((el) => {
    const r = el.getBoundingClientRect()
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return !!hit && el.contains(hit)
  })

for (const [name, viewport] of [
  ['desktop', { width: 1280, height: 800 }],
  ['phone', { width: 390, height: 844 }],
] as const) {
  test(`the sync conflict panel and the trip header stay clickable on ${name}`, async ({ page, api }) => {
    await page.setViewportSize(viewport)
    api.signedIn()
    await blockTiles(page)
    const server = new FakeSyncServer({ trip, role: 'owner' })
    server.addDay('d1', TRIP_ID, 0)
    server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
    server.addStop('s1', 'd1', 0, 'p-s1')
    server.legs = []
    api.mock('GET', `/api/trips/${TRIP_ID}/members`, {
      body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }],
    })
    api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
    api.mock('GET', '/api/sync', { respond: () => server.pull() })
    // Every pushed change clashes with a newer server version.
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
    await expect(panel).toContainText('My note')
    await expect(panel).toContainText('Their note')
    const keepMine = panel.getByRole('button', { name: 'Keep mine' })
    const keepTheirs = panel.getByRole('button', { name: 'Keep theirs' })
    expect(await reachable(keepMine)).toBe(true)
    expect(await reachable(keepTheirs)).toBe(true)

    const more = page.getByRole('button', { name: 'More' })
    if ((await more.count()) > 0) expect(await reachable(more)).toBe(true)
    const header = page.getByRole('link', { name: 'All trips' }).first()
    expect(await reachable(header)).toBe(true)
    const [p, h] = await Promise.all([panel.boundingBox(), header.boundingBox()])
    expect(p && h && (p.y + p.height <= h.y || h.y + h.height <= p.y)).toBe(true)

    // The new-trip overlay starts below the sync panel: the panel stays reachable and the form usable.
    await header.click()
    await page.getByRole('button', { name: 'Plan a new trip' }).click()
    const dialog = page.getByRole('dialog', { name: 'Where to?' })
    const search = dialog.getByRole('searchbox', { name: 'Where to?' })
    await expect(search).toBeVisible()
    // Let the sheet's slide-in finish: mid-animation the panel is partly off screen.
    await dialog.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)))
    expect(await reachable(search)).toBe(true)
    expect(await reachable(panel)).toBe(true)
    expect(await reachable(keepTheirs)).toBe(true)
    const [panelBox, dialogBox] = await Promise.all([panel.boundingBox(), dialog.boundingBox()])
    expect(dialogBox!.y).toBeGreaterThanOrEqual(panelBox!.y + panelBox!.height - 1)
    expect(await reachable(dialog.getByRole('button', { name: 'Create trip' }))).toBe(true)
    await page.keyboard.press('Escape')

    // Pinned: on a scrolled page the panel stays put and fixed controls sit right below it.
    await page.addStyleTag({ content: 'body { min-height: 300vh; }' })
    await page.evaluate(() => window.scrollTo(0, 200))
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0)
    const after = await panel.boundingBox()
    expect(after!.y).toBeCloseTo(panelBox!.y, 0)
    const signOut = page.getByRole('button', { name: 'Sign out' })
    const so = await signOut.boundingBox()
    expect(so!.y).toBeGreaterThanOrEqual(after!.y + after!.height)
    expect(so!.y - (after!.y + after!.height)).toBeLessThan(80)

    await keepTheirs.click()
    await expect(panel).toHaveCount(0)
  })
}
