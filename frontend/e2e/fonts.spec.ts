import { expect, test } from './fixtures/api'

test('Plus Jakarta Sans loads from the app origin, no external request', async ({ page, baseURL, api }) => {
  api.signedIn()
  const origin = new URL(baseURL!).origin
  const external: string[] = []
  const fontFiles: string[] = []
  page.on('request', (req) => {
    const url = new URL(req.url())
    if (url.protocol.startsWith('http') && url.origin !== origin) external.push(req.url())
    if (url.pathname.endsWith('.woff2')) fontFiles.push(url.pathname)
  })

  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1, name: 'Find your course.' })).toBeVisible()
  await page.evaluate(() => document.fonts.ready)

  expect(await page.evaluate(() => document.fonts.check("800 26px 'Plus Jakarta Sans'"))).toBe(true)
  const loaded = await page.evaluate(() =>
    [...document.fonts].filter((f) => f.family.includes('Plus Jakarta Sans') && f.status === 'loaded').length,
  )
  expect(loaded).toBeGreaterThan(0)
  expect(fontFiles.length).toBeGreaterThan(0)
  expect(external).toEqual([])
})
