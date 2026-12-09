import { test } from './fixtures/api'
import { syncPanelStaysReachableUnderSheet } from './fixtures/syncOverlay'

test('the sync conflict panel stays reachable while a shared sheet is open on a phone (390px)', async ({ page, api }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await syncPanelStaysReachableUnderSheet(page, api)
})
