import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { LOAD, MAP_SPEC_TIMEOUT } from './fixtures/phone'
import { readTop, setupTopOffset, TOP_OFFSET_PATHS, TRIP_ID } from './fixtures/topOffset'

// Bookings, Budget, Packing, Wishlist, Essentials and Members start at the same top offset as Today:
// no empty band above the back link on a phone, also on a notched phone with a safe-area inset.
test.describe.configure({ timeout: MAP_SPEC_TIMEOUT })

type Api = Parameters<Parameters<typeof test>[2]>[0]['api']

async function topOffsets(page: Page, api: Api, inset: number) {
  await setupTopOffset(page, api)
  if (inset > 0) {
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: inset, left: 0, bottom: 0, right: 0 } })
  }
  const ys: Record<string, number> = {}
  for (const path of TOP_OFFSET_PATHS) {
    await page.goto(`/trips/${TRIP_ID}${path}`, { timeout: LOAD })
    await expect(page.locator('[class$="__back"]').first()).toBeVisible({ timeout: LOAD })
    await page.evaluate(() => document.fonts.ready)
    await expect.poll(async () => (await readTop(page)).y, { timeout: LOAD }).toBeGreaterThan(0)
    ys[path] = (await readTop(page)).y
  }
  return ys
}

function expectSameTop(ys: Record<string, number>) {
  for (const path of TOP_OFFSET_PATHS) expect(Math.abs(ys[path] - ys['/today']), `${path} vs /today`).toBeLessThanOrEqual(1)
}

test('phone: trip pages start at the same top offset as Today', async ({ page, api }) => {
  expectSameTop(await topOffsets(page, api, 0))
})

test('phone: trip pages keep the same top offset under a 47 px safe-area inset', async ({ page, api }) => {
  const ys = await topOffsets(page, api, 47)
  expect(ys['/today'], 'Today clears the inset').toBeGreaterThanOrEqual(47)
  expectSameTop(ys)
})
