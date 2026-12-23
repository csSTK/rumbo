import type { BrowserContext, Page } from '@playwright/test'

import { expect, test } from './fixtures/api'

// Two tabs, one service worker (project "pwa"): a thumbnail another tab asked for before the sign-out must not
// be cached when it arrives afterwards. The /api is routed on the context: that also sees the worker's requests.
// The other tab is a document without app code (the app icon): the same worker serves it, but it never leaves for
// /login while its request is open, and never wipes the cache itself, which would hide a wrongly cached thumbnail.

const thumb = (photo: string) => `/api/trips/t1/photos/${photo}/thumb`

async function backend(context: BrowserContext) {
  let signedIn = true
  let release!: () => void
  const late = new Promise<void>((resolve) => (release = resolve))
  const asked: string[] = []
  const answered: string[] = []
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
      await route.fulfill({ status: 200, contentType: 'image/jpeg', body: 'jpeg' })
      answered.push(path)
      return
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
  return { asked, answered, release: () => release() }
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
  await other.goto('/icon-192.png')
  await other.waitForFunction(() => navigator.serviceWorker.controller !== null)

  // The worker does cache thumbnails: without the sign-out the late one would stay too.
  await other.evaluate((url) => fetch(url).then((r) => r.status), thumb('early'))
  await expect.poll(() => cachedThumbs(other)).toEqual([thumb('early')])

  // Not awaited in the page: what happens to the request is watched from outside it.
  await other.evaluate((url) => void fetch(url), thumb('late'))
  await expect.poll(() => server.asked).toContain(thumb('late'))

  await page.goto('/')
  await page.getByRole('button', { name: 'Sign out', exact: true }).click()
  await expect(page).toHaveURL(/\/login/)
  // The address changes before the wipe is over, and a wipe still running would delete a wrongly cached
  // thumbnail. The sign-in form only shows once it is done.
  await expect(page.getByLabel('Email')).toBeVisible()
  await expect.poll(() => cachedThumbs(page)).toEqual([])

  server.release()
  await expect.poll(() => server.answered).toContain(thumb('late'))
  // The worker writes the cache after it got the answer: give a wrong write the time to happen.
  await page.waitForTimeout(1000)
  expect(await cachedThumbs(page)).toEqual([])
})
