import type { BrowserContext, Page } from '@playwright/test'

import { expect, test } from './fixtures/api'

// Two tabs, one service worker (project "pwa"): a thumbnail another tab asked for before the sign-out must not
// be cached when it arrives afterwards. The /api is routed on the context: that also sees the worker's requests.

const thumb = (photo: string) => `/api/trips/t1/photos/${photo}/thumb`

async function backend(context: BrowserContext) {
  let signedIn = true
  let release!: () => void
  const late = new Promise<void>((resolve) => (release = resolve))
  const asked: string[] = []
  const bodies: Record<string, unknown> = {
    'GET /api/auth/config': { dev_login: false, transit_plans: false, transit_sources_url: '' },
    'GET /api/ai-settings': { active_provider: null, providers: [] },
    'GET /api/sync': { cursor: 'c0', memberships: [], trips: [], days: [], stops: [], places: [], route_legs: [] },
    'GET /api/trips': [],
    'GET /api/invites': [],
    'GET /api/notifications': { items: [], unread_count: 0, has_more: false },
  }
  await context.route((url) => url.pathname.startsWith('/api/'), async (route) => {
    const path = new URL(route.request().url()).pathname
    const key = `${route.request().method()} ${path}`
    if (path.endsWith('/thumb')) {
      asked.push(path)
      if (path === thumb('late')) await late
      return route.fulfill({ status: 200, contentType: 'image/jpeg', body: 'jpeg' })
    }
    if (key === 'GET /api/auth/me') {
      return signedIn
        ? route.fulfill({ json: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' } })
        : route.fulfill({ status: 401, json: { code: 'unauthorized', message: 'Not signed in' } })
    }
    if (key === 'POST /api/auth/logout') {
      signedIn = false
      return route.fulfill({ status: 204 })
    }
    return route.fulfill({ json: bodies[key] ?? [] })
  })
  return { asked, release: () => release() }
}

const controlled = async (page: Page) => {
  await page.goto('/')
  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.reload()
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
}

const cachedThumbs = (page: Page) =>
  page.evaluate(async () => {
    const cache = await caches.open('rumbo-photo-thumbs')
    return (await cache.keys()).map((request) => new URL(request.url).pathname)
  })

test('a thumbnail that arrives after a sign-out in another tab is not cached', async ({ context, page }) => {
  const server = await backend(context)
  await controlled(page)
  const other = await context.newPage()
  await controlled(other)

  // The worker does cache thumbnails: without the sign-out the late one would stay too.
  await other.evaluate((url) => fetch(url).then((r) => r.status), thumb('early'))
  await expect.poll(() => cachedThumbs(other)).toEqual([thumb('early')])

  const pending = other.evaluate((url) => fetch(url).then((r) => r.status), thumb('late'))
  await expect.poll(() => server.asked).toContain(thumb('late'))

  await page.goto('/')
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await expect(page).toHaveURL(/\/login/)

  server.release()
  expect(await pending).toBe(200)
  // The worker writes the cache after it answered: give a wrong write the time to happen.
  await page.waitForTimeout(1000)
  expect(await cachedThumbs(page)).toEqual([])
})
