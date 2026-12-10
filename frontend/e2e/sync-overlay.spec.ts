import { test } from './fixtures/api'
import { syncPanelStaysReachableUnderSheet } from './fixtures/syncOverlay'

test('the sync conflict panel stays reachable while a shared sheet is open on desktop (1280px)', async ({ page, api }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await syncPanelStaysReachableUnderSheet(page, api)
})
