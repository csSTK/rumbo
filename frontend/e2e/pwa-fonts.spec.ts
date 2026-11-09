import { expect, test } from './fixtures/api'

// Production build (project "pwa"): the font files are precached and work offline.
test('Plus Jakarta Sans works offline from the precache', async ({ page, context, api }) => {
  api.signedIn()
  await page.goto('/')
  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.reload()
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)

  await context.setOffline(true)
  await page.reload()
  await expect(page.getByRole('heading', { level: 1, name: 'Find your course.' })).toBeVisible()
  await page.evaluate(() => document.fonts.ready)
  expect(await page.evaluate(() => document.fonts.check("800 26px 'Plus Jakarta Sans'"))).toBe(true)
  const loaded = await page.evaluate(() =>
    [...document.fonts].filter((f) => f.family.includes('Plus Jakarta Sans') && f.status === 'loaded').length,
  )
  expect(loaded).toBeGreaterThan(0)
})
