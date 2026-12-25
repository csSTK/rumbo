import type { Page } from '@playwright/test'
import { type ApiMock, expect, test } from './fixtures/api'
import { LOAD, MAP_SPEC_TIMEOUT } from './fixtures/phone'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'
import { blockTiles } from './fixtures/tiles'

/** The map credit (OpenFreeMap, OpenMapTiles, OpenStreetMap) must be readable and tappable on phones: above the
 *  floating tab bar and the collapsed sheet, in light and dark, and dark mode shows no bright rim. */

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: TRIP_ID, title: 'Lisbon weekend', start_date: null, end_date: null, travel_style: 'city_trip',
  vehicle_profile: null, max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

async function setup(page: Page, api: ApiMock) {
  api.signedIn()
  await blockTiles(page)
  // The real TileJSON carries the credit; the shared stub has none, so the control would stay hidden.
  await page.route('https://tiles.openfreemap.org/planet', (route) =>
    route.fulfill({
      json: {
        tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14,
        attribution:
          '<a href="https://openfreemap.org" target="_blank">OpenFreeMap</a> <a href="https://www.openmaptiles.org/" target="_blank">&copy; OpenMapTiles</a> Data from <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a>',
      },
    }),
  )
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-a', 'Alfama', -9.13, 38.71)
  server.addStop('s1', 'd1', 0, 'p-a')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  await page.goto(`/trips/${TRIP_ID}`)
  await expect(page.getByRole('region', { name: 'Day plan' })).toBeVisible({ timeout: LOAD })
  await expect(page.locator('.maplibregl-ctrl-attrib-button')).toBeVisible({ timeout: LOAD })
}

/** The element at the centre of the attribution button is the button (or inside the control), not the bar or sheet. */
async function hit(page: Page) {
  return page.evaluate(() => {
    const button = document.querySelector('.maplibregl-ctrl-attrib-button')
    if (!button) return { found: false, touch: false, hit: false, aboveBar: false }
    const r = button.getBoundingClientRect()
    const at = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
    const bar = document.querySelector('.tab-bar')?.getBoundingClientRect()
    const edge = document.elementFromPoint(r.x + r.width / 2 - 20, r.y + r.height / 2)
    return { found: true, touch: edge === button, hit: !!at?.closest('.maplibregl-ctrl-attrib'), aboveBar: !!bar && r.bottom <= bar.top }
  })
}

type Layout = { state: 'expanded' | 'collapsed' | 'missing'; problems: string[] }

/**
 * One snapshot of the control (boxes and the expanded class read in the same evaluate, so MapLibre toggling the compact
 * state cannot fall between two reads). The stock layout: the button is absolutely placed at the control's top right
 * and the credit text sits left of it, so a collapsed pill has no blank gap.
 */
const layout = (page: Page): Promise<Layout> =>
  page.evaluate(() => {
    const ctrlEl = document.querySelector('.maplibregl-ctrl-attrib')
    const rect = (sel: string) => {
      const r = document.querySelector(sel)?.getBoundingClientRect()
      return r && r.width > 0 ? { top: r.top, right: r.right, left: r.left } : null
    }
    const ctrl = rect('.maplibregl-ctrl-attrib')
    const button = rect('.maplibregl-ctrl-attrib-button')
    const text = rect('.maplibregl-ctrl-attrib-inner')
    if (!ctrl || !button) return { state: 'missing' as const, problems: ['control or button has no box'] }
    const expanded = ctrlEl?.classList.contains('maplibregl-compact-show') ?? false
    const problems: string[] = []
    if (Math.abs(ctrl.right - button.right) > 1.5) problems.push(`button right ${button.right} vs control ${ctrl.right}`)
    if (Math.abs(ctrl.top - button.top) > 1.5) problems.push(`button top ${button.top} vs control ${ctrl.top}`)
    if (button.left < ctrl.left) problems.push('button left of the control')
    if (!expanded && button.left - ctrl.left > 2) problems.push(`blank gap of ${button.left - ctrl.left}`)
    if (expanded && !text) problems.push('credit text hidden')
    if (expanded && text && text.right > button.left + 1) problems.push('credit text overlaps the button')
    return { state: expanded ? ('expanded' as const) : ('collapsed' as const), problems }
  })

/** Polls one snapshot until the layout is right (and, with `not`, in another state than that one). */
async function settledLayout(page: Page, not?: Layout['state']): Promise<Layout['state']> {
  let last: Layout = { state: 'missing', problems: [] }
  await expect
    .poll(
      async () => {
        last = await layout(page)
        return last.problems.length === 0 && last.state !== 'missing' && last.state !== not ? last.state : last.problems.join('; ') || last.state
      },
      { timeout: LOAD },
    )
    .toMatch(/^(expanded|collapsed)$/)
  return last.state
}

const rim = (page: Page) =>
  page.evaluate(() => {
    const c = getComputedStyle(document.querySelector('.maplibregl-ctrl-attrib') as Element).backgroundColor
    return (c.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number)
  })

test.describe('map attribution on a phone', () => {
  test.describe.configure({ timeout: MAP_SPEC_TIMEOUT })

  for (const theme of ['light', 'dark'] as const) {
    test(`is above the tab bar and tappable in ${theme}`, async ({ page, api }) => {
      await setup(page, api)
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme)
      await expect.poll(() => hit(page), { timeout: LOAD }).toEqual({ found: true, touch: true, hit: true, aboveBar: true })
      const before = await settledLayout(page)
      await page.locator('.maplibregl-ctrl-attrib-button').click()
      await settledLayout(page, before)
      await expect(page.locator('.maplibregl-ctrl-attrib-inner')).toContainText('OpenStreetMap')
      expect(await hit(page)).toMatchObject({ hit: true })
      if (theme === 'dark') expect(Math.max(...(await rim(page)))).toBeLessThan(120)
    })
  }
  test('is above the collapsed sheet on the Map tab', async ({ page, api }) => {
    await setup(page, api)
    await page.getByRole('navigation', { name: 'Trip' }).getByRole('button', { name: 'Map' }).click()
    await expect.poll(() => hit(page), { timeout: LOAD }).toEqual({ found: true, touch: true, hit: true, aboveBar: true })
  })
})
