import { expect, test } from './fixtures/api'
import { LOAD, MAP_SPEC_TIMEOUT } from './fixtures/phone'
import { readTop, setupTopOffset, TOP_OFFSET_PATHS, TRIP_ID } from './fixtures/topOffset'

// Bookings, Budget, Packing, Wishlist, Essentials and Members start at the same top offset as Today:
// no empty band above the back link on a phone.
test.describe.configure({ timeout: MAP_SPEC_TIMEOUT })

test('phone: trip pages start at the same top offset as Today', async ({ page, api }) => {
  await setupTopOffset(page, api)
  const ys: Record<string, number> = {}
  for (const path of TOP_OFFSET_PATHS) {
    await page.goto(`/trips/${TRIP_ID}${path}`, { timeout: LOAD })
    await expect(page.locator('[class$="__back"]').first()).toBeVisible({ timeout: LOAD })
    await page.evaluate(() => document.fonts.ready)
    await expect.poll(async () => (await readTop(page)).y, { timeout: LOAD }).toBeGreaterThan(0)
    ys[path] = (await readTop(page)).y
  }
  for (const path of TOP_OFFSET_PATHS) expect(Math.abs(ys[path] - ys['/today']), `${path} vs /today`).toBeLessThanOrEqual(1)
})
