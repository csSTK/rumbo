import type { Page } from '@playwright/test'
import { type ApiMock, expect, test } from './fixtures/api'
import { appRendered, blockTiles, LOAD, MAP_SPEC_TIMEOUT } from './fixtures/phone'
import { withoutWebGL } from './fixtures/tiles'

// The page draws the world map, so a cold dev-server load can take longer than the default test timeout.
test.describe.configure({ timeout: MAP_SPEC_TIMEOUT })

/** The Where I've been summary on a phone: its figures form an even two-column grid with equal cells. */

const stats = {
  countries: 2, places: 3, trips: 2, nights: 12, km_driven: 1234, km_other: 560,
  first_trip: { trip_id: 't1', name: 'Iberia with a very long trip name', date: '2025-05-01' },
  latest_trip: { trip_id: 't2', name: 'Algarve', date: '2026-06-03' },
}

async function open(page: Page, api: ApiMock, width: number) {
  api.signedIn()
  await page.setViewportSize({ width, height: 800 })
  await blockTiles(page)
  await withoutWebGL(page)
  api.mock('GET', '/api/me/visited', {
    body: { years: [2026], stats, stats_by_year: { '2026': stats }, countries: [], places: [], trips: [] },
  })
  await page.goto('/visited', { timeout: LOAD })
  await appRendered(page)
  await expect(page.locator('.visited__stat').first()).toBeVisible({ timeout: LOAD })
}

for (const width of [320, 390]) {
  test(`${width} px: the summary cells form equal columns, the text cells included`, async ({ page, api }) => {
    await open(page, api, width)
    const cells = page.locator('.visited__stats .visited__stat')
    await expect(cells).toHaveCount(8)
    const boxes = await cells.evaluateAll((els) => els.map((el) => el.getBoundingClientRect()))
    const widths = boxes.map((b) => Math.round(b.width))
    expect(new Set(widths).size, `cell widths ${widths.join(', ')}`).toBe(1)
    const lefts = [...new Set(boxes.map((b) => Math.round(b.left)))]
    expect(lefts.length, `columns at x ${lefts.join(', ')}`).toBe(2)
  })
}
