import { expect, test } from './fixtures/api'

// Runs against the production build served by `vite preview` (project "pwa").

async function untilControlled(page: import('@playwright/test').Page) {
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready
  })
  // First load is not controlled; a reload puts the page under the worker.
  await page.reload()
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
}

test('manifest and icons meet the installability criteria', async ({ page, request, api }) => {
  api.signedIn()
  await page.goto('/')
  const href = await page.locator('link[rel="manifest"]').getAttribute('href')
  expect(href).toBeTruthy()
  const res = await request.get(new URL(href!, page.url()).toString())
  expect(res.ok()).toBe(true)
  const manifest = await res.json()

  expect(manifest).toMatchObject({
    name: 'Rumbo',
    short_name: 'Rumbo',
    display: 'standalone',
    orientation: 'portrait',
    start_url: '/',
  })
  expect(manifest.theme_color).toBeTruthy()
  expect(manifest.background_color).toBeTruthy()

  const sizes = (manifest.icons as { sizes: string; purpose?: string }[]).map((i) => `${i.sizes}${i.purpose ? `:${i.purpose}` : ''}`)
  expect(sizes).toEqual(expect.arrayContaining(['192x192', '512x512', '512x512:maskable']))
  for (const icon of manifest.icons as { src: string; type: string }[]) {
    const r = await request.get(new URL(icon.src, page.url()).toString())
    expect(r.ok(), icon.src).toBe(true)
    expect(r.headers()['content-type']).toContain(icon.type)
  }
  const touch = await page.locator('link[rel="apple-touch-icon"]').getAttribute('href')
  expect((await request.get(new URL(touch!, page.url()).toString())).ok()).toBe(true)

  await page.evaluate(() => navigator.serviceWorker.ready)
  expect(await page.evaluate(() => navigator.serviceWorker.getRegistrations().then((r) => r.length))).toBe(1)
})

test('app shell loads offline after the first visit', async ({ page, context, api }) => {
  api.signedIn()
  await page.goto('/')
  await untilControlled(page)

  await context.setOffline(true)
  await page.reload()
  await expect(page.getByRole('heading', { level: 1, name: 'Find your course.' })).toBeVisible()
})

test('/api requests are never served from cache', async ({ page, api }) => {
  api.signedIn()
  api.mock('GET', '/api/ping', { body: { n: 1 } })
  api.mock('GET', '/api/x', { body: { n: 3 } })
  await page.goto('/')
  await untilControlled(page)

  const get = () => page.evaluate(() => fetch('/api/ping').then((r) => r.json()))
  expect(await get()).toEqual({ n: 1 })
  api.mock('GET', '/api/ping', { body: { n: 2 } })
  expect(await get()).toEqual({ n: 2 })

  // Workbox writes to the cache asynchronously: watch for a while before concluding.
  const cachedApiPaths = async () =>
    page.evaluate(async () => {
      const urls: string[] = []
      for (const name of await caches.keys()) {
        for (const req of await (await caches.open(name)).keys()) urls.push(new URL(req.url).pathname)
      }
      return urls.filter((p) => p.startsWith('/api'))
    })
  // Sample the caches repeatedly (expect.poll waits between samples) and collect every /api
  // path ever seen. The poll only ends once enough samples exist; any entry fails the test.
  const seen: string[] = []
  let samples = 0
  await expect
    .poll(
      async () => {
        seen.push(...(await cachedApiPaths()))
        return ++samples
      },
      { intervals: [200], timeout: 5000 },
    )
    .toBeGreaterThanOrEqual(5)
  expect(seen).toEqual([])

  // A navigation to /api/... must not be answered with the app shell.
  await page.goto('/api/x')
  await expect(page.locator('#root')).toHaveCount(0)
  expect(await page.content()).toContain('"n":3')
})
