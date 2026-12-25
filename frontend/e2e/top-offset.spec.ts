import { expect, test } from './fixtures/api'
import { setupTopOffset, TOP_OFFSET_PATHS, TRIP_ID } from './fixtures/topOffset'

// Desktop keeps the top padding of the six pages: space-7 (the full-width desktop panel).
for (const path of TOP_OFFSET_PATHS.filter((p) => p !== '/today')) {
  test(`desktop: ${path} keeps its top padding`, async ({ page, api }) => {
    await setupTopOffset(page, api)
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto(`/trips/${TRIP_ID}${path}`)
    const section = page.locator('main section[data-layout="desktop"]').first()
    await expect(section).toBeVisible()
    const expected = await page.evaluate(() => {
      const probe = document.createElement('div')
      probe.style.paddingTop = 'var(--space-7)'
      document.body.append(probe)
      const v = parseFloat(getComputedStyle(probe).paddingTop)
      probe.remove()
      return v
    })
    expect(expected).toBeGreaterThan(0)
    await expect.poll(() => section.evaluate((el) => parseFloat(getComputedStyle(el).paddingTop))).toBe(expected)
  })
}
