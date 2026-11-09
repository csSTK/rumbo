import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'

// Runs against the production build served by `vite preview` (project "pwa").

async function untilControlled(page: Page) {
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready
  })
  // First load is not controlled; a reload puts the page under the worker.
  await page.reload()
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
}

// Fetches an /api path from inside the page, so the service worker sees the request too.
// Status and content type are returned unparsed so the caller can check them first.
async function fetchFromPage(page: Page, path: string) {
  return page.evaluate(async (p) => {
    const res = await fetch(p)
    return { status: res.status, contentType: res.headers.get('content-type') ?? '', text: await res.text() }
  }, path)
}

// Asserts the mock's JSON answer before parsing. If the service worker answers /api with the
// app shell (index.html), the body is HTML: report that as the cause, not a JSON syntax error.
async function expectApiJson(page: Page, path: string, body: unknown) {
  const res = await fetchFromPage(page, path)
  expect(res.status, `${path}: expected HTTP 200 from the mock, got ${res.status}`).toBe(200)
  expect(
    res.contentType,
    `${path}: expected application/json, got "${res.contentType}". ` +
      'An HTML body means the service worker served the app shell or a cached page for /api.',
  ).toContain('application/json')
  expect(JSON.parse(res.text), `${path}: JSON body`).toEqual(body)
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

  await expectApiJson(page, '/api/ping', { n: 1 })
  api.mock('GET', '/api/ping', { body: { n: 2 } })
  // A cached copy of the first answer would come back here instead of the new mock response.
  await expectApiJson(page, '/api/ping', { n: 2 })

  const cachedApiPaths = () =>
    page.evaluate(async () => {
      const urls: string[] = []
      for (const name of await caches.keys()) {
        for (const req of await (await caches.open(name)).keys()) urls.push(new URL(req.url).pathname)
      }
      return urls.filter((p) => p.startsWith('/api'))
    })
  // Absence check for the cache. Workbox writes to the cache asynchronously, after the response
  // has already been returned, so one look right after the fetch could miss a late write. The
  // poll takes a sample every 200ms and records every /api path seen; it resolves once 5 samples
  // exist (about 1s), and only then is the collected list asserted empty. The 5s timeout is an
  // upper bound for slow runs, not the expected wait.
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
  expect(seen, 'cache entries for /api paths (must be none)').toEqual([])

  // A navigation to /api/... must not be answered with the app shell: no #root, the mock JSON.
  await page.goto('/api/x')
  await expect(page.locator('#root'), '/api/x navigation rendered the app shell').toHaveCount(0)
  expect(await page.content(), '/api/x navigation body').toContain('"n":3')
})
