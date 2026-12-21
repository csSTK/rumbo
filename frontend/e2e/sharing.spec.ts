import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { serveDevServerFromNode } from './fixtures/devServer'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'
import { blockTiles } from './fixtures/tiles'

const id = '11111111-1111-4111-8111-111111111111'
const trip = {
  id,
  title: 'Lofoten',
  start_date: null,
  end_date: null,
  travel_style: 'road_trip',
  vehicle_profile: null,
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
  version: 1,
  created_at: '2026-11-09T10:00:00Z',
  updated_at: '2026-11-09T10:00:00Z',
}
const TOKEN = 'tok_AbC-123'
const shared = {
  trip: { title: 'Lofoten', start_date: '2027-06-01', end_date: '2027-06-02', travel_style: 'road_trip' },
  days: [
    {
      position: 0,
      title: 'Reine',
      stops: [
        { id: 's1', position: 0, kind: 'sight', planned_arrival: '10:00:00', planned_departure: null, duration_minutes: 90, place: { name: 'Reine', longitude: 13.09, latitude: 67.93 } },
        { id: 's2', position: 1, kind: 'sleep', planned_arrival: null, planned_departure: null, duration_minutes: null, place: { name: 'Hamnoy', longitude: 13.13, latitude: 67.95 } },
      ],
    },
  ],
  legs: [{ from_stop_id: 's1', to_stop_id: 's2', mode: 'car', distance_m: 5000, duration_s: 600, geometry: [[13.09, 67.93], [13.13, 67.95]] }],
}
const unauthorized = { code: 'unauthorized', message: 'Not signed in' }

/** An anonymous visitor's page: only the public shared API answers; anything else fails the test. */
async function anonymousPage(browser: import('@playwright/test').Browser, baseURL: string | undefined, calls: string[], body: unknown = shared): Promise<Page> {
  const context = await browser.newContext({ baseURL })
  if (baseURL) await serveDevServerFromNode(context, baseURL)
  const page = await context.newPage()
  await blockTiles(page)
  await page.route((url) => url.pathname.startsWith('/api/'), async (route) => {
    const url = new URL(route.request().url())
    const key = `${route.request().method()} ${url.pathname}`
    calls.push(key)
    if (key === `GET /api/shared/${TOKEN}`) return route.fulfill({ json: body })
    if (key === 'GET /api/auth/me') return route.fulfill({ status: 401, json: unauthorized })
    if (key === 'GET /api/auth/config') return route.fulfill({ json: { dev_login: false } })
    return route.fulfill({ status: 501, json: { code: 'unmocked', message: key } })
  })
  return page
}

test('owner creates, copies and revokes a share link; an anonymous visitor opens it', async ({ page, api, context, browser, baseURL }) => {
  await blockTiles(page)
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  api.signedIn()
  serveSync(api, new FakeSyncServer({ trip, role: 'owner' }))
  api.mock('GET', `/api/trips/${id}/feasibility`, { body: [] })
  let active = false
  api.mock('GET', `/api/trips/${id}/share-link`, {
    respond: () => ({ active, created_at: active ? '2026-11-09T10:00:00Z' : null }),
  })
  api.mock('POST', `/api/trips/${id}/share-link`, {
    status: 201,
    respond: () => {
      active = true
      return { token: TOKEN, created_at: '2026-11-09T10:00:00Z' }
    },
  })
  api.mock('DELETE', `/api/trips/${id}/share-link`, {
    status: 204,
    respond: () => {
      active = false
      return null
    },
  })

  await page.goto(`/trips/${id}`)
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('menuitem', { name: 'Share' }).click()
  const dialog = page.getByRole('dialog', { name: 'Share this trip' })
  // The backdrop sits on the --z-dialog layer, above the day sheet (the create-trip backdrop had no z-index before).
  const layers = await page.evaluate(() => {
    const z = (el: Element | null) => (el ? getComputedStyle(el).zIndex : null)
    const dialogLayer = getComputedStyle(document.documentElement).getPropertyValue('--z-dialog').trim()
    return { dialogLayer, backdrop: z(document.querySelector('.sheet-backdrop')), sheet: z(document.querySelector('.glass-sheet')) }
  })
  expect(layers.dialogLayer).not.toBe('')
  expect(layers.backdrop).toBe(layers.dialogLayer)
  expect(Number(layers.backdrop)).toBeGreaterThan(Number(layers.sheet))
  await dialog.getByRole('button', { name: 'Create link' }).click()
  const link = dialog.getByLabel('Share link')
  await expect(link).toHaveValue(/\/shared\/tok_AbC-123$/)
  await dialog.getByRole('button', { name: 'Copy' }).click()
  await expect(dialog.getByRole('button', { name: 'Copied' })).toBeVisible()
  const url = await link.inputValue()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(url)

  // Anonymous browser context: sees the itinerary, is asked to sign in to copy, never calls sync.
  const calls: string[] = []
  const visitor = await anonymousPage(browser, baseURL, calls)
  await visitor.goto(new URL(url).pathname)
  await expect(visitor.getByRole('heading', { name: 'Lofoten' })).toBeVisible()
  await expect(visitor.getByRole('region', { name: 'Day 1: Reine' }).getByText('Hamnoy')).toBeVisible()
  await expect(visitor.locator('meta[name="referrer"]')).toHaveAttribute('content', 'no-referrer')
  await visitor.getByRole('button', { name: 'Copy to my trips' }).click()
  await expect(visitor).toHaveURL(/\/login$/)
  expect(calls.some((c) => c.includes('/api/sync'))).toBe(false)
  await visitor.context().close()

  // Revoke.
  const revoke = dialog.getByRole('button', { name: 'Revoke link' })
  await expect(revoke).toBeEnabled()
  const revoked = page.waitForResponse((r) => r.request().method() === 'DELETE' && r.url().endsWith(`/api/trips/${id}/share-link`))
  await revoke.click()
  await revoked
  await expect(dialog.getByRole('button', { name: 'Create link' })).toBeVisible()
})

test('a viewer does not see the Share button', async ({ page, api }) => {
  await blockTiles(page)
  api.signedIn()
  serveSync(api, new FakeSyncServer({ trip, role: 'viewer' }))
  api.mock('GET', `/api/trips/${id}/feasibility`, { body: [] })
  await page.goto(`/trips/${id}`)
  await page.getByRole('button', { name: 'More' }).click()
  await expect(page.getByRole('menuitem', { name: 'Members' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Share' })).toHaveCount(0)
})

test('a revoked or unknown link says so', async ({ page, api }) => {
  await blockTiles(page)
  api.mock('GET', `/api/shared/${TOKEN}`, { status: 404, body: { code: 'not_found', message: 'Not found' } })
  await page.goto(`/shared/${TOKEN}`)
  await expect(page.getByRole('alert')).toContainText('no longer available')
})

test('a signed-in user copies the shared trip with a new start date', async ({ page, api }) => {
  await blockTiles(page)
  api.signedIn()
  api.mock('GET', `/api/shared/${TOKEN}`, { body: shared })
  let body: unknown = null
  api.mock('POST', `/api/shared/${TOKEN}/copy`, {
    status: 201,
    respond: (request) => {
      body = request.postDataJSON()
      return { ...trip, id: '22222222-2222-4222-8222-222222222222', role: 'owner' }
    },
  })
  api.mock('GET', '/api/trips/22222222-2222-4222-8222-222222222222/feasibility', { body: [] })
  serveSync(api, new FakeSyncServer({ trip: { ...trip, id: '22222222-2222-4222-8222-222222222222' }, role: 'owner' }))

  await page.goto(`/shared/${TOKEN}`)
  await page.getByRole('button', { name: 'Copy to my trips' }).click()
  const dialog = page.getByRole('dialog', { name: 'Copy to my trips' })
  await dialog.getByRole('button', { name: 'Copy trip' }).click()
  await expect(dialog.getByRole('alert')).toContainText('start date')
  await dialog.getByLabel('Start date').fill('2027-08-01')
  await dialog.getByRole('button', { name: 'Copy trip' }).click()
  await expect(page).toHaveURL(/\/trips\/22222222-2222-4222-8222-222222222222$/)
  expect(body).toEqual({ start_date: '2027-08-01' })
})

test('a signed-in user saves the shared trip as a template', async ({ page, api }) => {
  await blockTiles(page)
  api.signedIn()
  api.mock('GET', `/api/shared/${TOKEN}`, { body: shared })
  let body: unknown = null
  api.mock('POST', `/api/shared/${TOKEN}/templates`, {
    status: 201,
    respond: (request) => {
      body = request.postDataJSON()
      return {
        id: '33333333-3333-4333-8333-333333333333',
        title: 'Lofoten week',
        description: null,
        travel_style: 'road_trip',
        day_count: 1,
        stay_names: [],
        preview_points: [],
        created_at: '2026-11-09T10:00:00Z',
        updated_at: '2026-11-09T10:00:00Z',
      }
    },
  })

  await page.goto(`/shared/${TOKEN}`)
  await page.getByRole('button', { name: 'Save as template' }).click()
  const dialog = page.getByRole('dialog', { name: 'Save as template' })
  await expect(dialog.getByText('Copies the plan without notes.')).toBeVisible()
  await dialog.getByLabel('Template name').fill('Lofoten week')
  await dialog.getByRole('button', { name: 'Save template' }).click()
  await expect(dialog.getByText('Template saved.')).toBeVisible()
  expect(body).toEqual({ title: 'Lofoten week', description: null })
})

test('copying while signed out goes to sign-in and returns to the shared page afterwards', async ({ page, api }) => {
  await blockTiles(page)
  let signedIn = false
  api.mock('GET', `/api/shared/${TOKEN}`, { body: shared })
  api.mock('GET', '/api/auth/me', { body: { id: 'u1', email: 'ada@example.com', display_name: '' } })
  // Until the dev login happens, /me answers 401 (this route runs before the fixture's).
  await page.route('**/api/auth/me', async (route) => {
    if (signedIn) return route.fallback()
    await route.fulfill({ status: 401, json: { code: 'unauthorized', message: 'Not signed in' } })
  })
  api.mock('GET', '/api/auth/config', { body: { dev_login: true } })
  api.mock('POST', '/api/auth/dev-login', { respond: () => ((signedIn = true), { id: 'u1' }) })
  api.mock('GET', '/api/trips', { body: [] })

  await page.goto(`/shared/${TOKEN}`)
  await page.getByRole('button', { name: 'Copy to my trips' }).click()
  await expect(page).toHaveURL(/\/login$/)
  await page.getByLabel('Email').fill('ada@example.com')
  await page.getByRole('button', { name: 'Sign in instantly (dev)' }).click()
  await expect(page).toHaveURL(new RegExp(`/shared/${TOKEN}$`))
  await expect(page.getByRole('heading', { name: 'Lofoten' })).toBeVisible()
})

test('owner toggles the start and end switch of an active link; the shared page shows the origin', async ({ page, api, browser, baseURL }) => {
  await blockTiles(page)
  api.signedIn()
  serveSync(api, new FakeSyncServer({ trip: { ...trip, origin_place_id: '22222222-2222-4222-8222-222222222222' }, role: 'owner' }))
  api.mock('GET', `/api/trips/${id}/feasibility`, { body: [] })
  let include = false
  const patches: unknown[] = []
  api.mock('GET', `/api/trips/${id}/share-link`, {
    respond: () => ({ active: true, created_at: '2026-11-09T10:00:00Z', include_origin: include }),
  })
  api.mock('PATCH', `/api/trips/${id}/share-link`, {
    respond: (req) => {
      const body = JSON.parse(req.postData() ?? '{}')
      patches.push(body)
      include = body.include_origin
      return { active: true, created_at: '2026-11-09T10:00:00Z', include_origin: include }
    },
  })

  await page.goto(`/trips/${id}`)
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('menuitem', { name: 'Share' }).click()
  const dialog = page.getByRole('dialog', { name: 'Share this trip' })
  const sw = dialog.getByRole('switch', { name: 'Show start and end' })
  await expect(sw).not.toBeChecked()
  await sw.click()
  await expect(sw).toBeChecked()
  await expect.poll(() => patches).toEqual([{ include_origin: true }])

  const visitor = await anonymousPage(browser, baseURL, [], {
    ...shared,
    trip: { ...shared.trip, origin: { name: 'Hamburg', longitude: 10, latitude: 53.5 } },
    origin_legs: [],
  })
  await visitor.goto(`/shared/${TOKEN}`)
  await expect(visitor.getByRole('region', { name: 'Day 1: Reine' }).getByText('Start: Hamburg')).toBeVisible()
  await expect(visitor.getByRole('region', { name: 'Day 1: Reine' }).getByText('Back to Hamburg')).toBeVisible()
  await expect(visitor.locator('[data-home]')).toHaveCount(1)
  await visitor.context().close()
})

test('owner toggles the wishlist switch of an active link', async ({ page, api }) => {
  await blockTiles(page)
  api.signedIn()
  serveSync(api, new FakeSyncServer({ trip, role: 'owner' }))
  api.mock('GET', `/api/trips/${id}/feasibility`, { body: [] })
  let include = false
  const patches: unknown[] = []
  api.mock('GET', `/api/trips/${id}/share-link`, {
    respond: () => ({ active: true, created_at: '2026-11-09T10:00:00Z', include_origin: false, include_wishlist: include }),
  })
  api.mock('PATCH', `/api/trips/${id}/share-link`, {
    respond: (req) => {
      const body = JSON.parse(req.postData() ?? '{}')
      patches.push(body)
      include = body.include_wishlist
      return { active: true, created_at: '2026-11-09T10:00:00Z', include_origin: false, include_wishlist: include }
    },
  })

  await page.goto(`/trips/${id}`)
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('menuitem', { name: 'Share' }).click()
  const dialog = page.getByRole('dialog', { name: 'Share this trip' })
  const sw = dialog.getByRole('switch', { name: 'Copy wishlist' })
  await expect(sw).not.toBeChecked()
  await sw.click()
  await expect(sw).toBeChecked()
  await expect.poll(() => patches).toEqual([{ include_wishlist: true }])
})

test('the shared page groups days under stays and expands collapsed free days', async ({ page, api }) => {
  await blockTiles(page)
  const stop = { id: 's9', position: 0, kind: 'sight', planned_arrival: null, planned_departure: null, duration_minutes: null, place: { name: 'Lighthouse', longitude: 13.1, latitude: 67.9 } }
  const empty = (position: number, date: string) => ({ position, date, stay_position: 0, title: null, stops: [] })
  api.mock('GET', `/api/shared/${TOKEN}`, {
    body: {
      trip: shared.trip,
      stays: [{ position: 0, nights: 3, place: { name: 'Reine', longitude: 13.09, latitude: 67.93 } }],
      days: [{ position: 0, date: '2027-06-01', stay_position: 0, title: null, stops: [stop] }, empty(1, '2027-06-02'), empty(2, '2027-06-03')],
      legs: [],
    },
  })
  await page.goto(`/shared/${TOKEN}`)
  const stay = page.getByRole('group', { name: 'Reine' })
  await expect(stay).toContainText('3 nights')
  await expect(stay.getByRole('region', { name: 'Day 1' })).toContainText('Jun 1, 2027')
  const toggle = stay.getByRole('button', { name: /2 free days/ })
  await expect(stay.getByRole('region', { name: 'Day 2' })).toHaveCount(0)
  await toggle.click()
  await expect(stay.getByRole('region', { name: 'Day 2' })).toBeVisible()
})

/** A stateful share-link backend: the link keeps the flags it was created with, like the server. */
function mockShareLinkServer(api: Parameters<Parameters<typeof test>[2]>[0]['api']) {
  const state = { active: false, include_wishlist: false, creates: [] as unknown[], copies: [] as unknown[], copiedWithWishlist: [] as boolean[] }
  const status = () => ({
    active: state.active,
    created_at: state.active ? '2026-11-09T10:00:00Z' : null,
    include_origin: false,
    include_wishlist: state.active && state.include_wishlist,
  })
  api.mock('GET', `/api/trips/${id}/share-link`, { respond: status })
  api.mock('POST', `/api/trips/${id}/share-link`, {
    status: 201,
    respond: (req) => {
      const body = JSON.parse(req.postData() ?? '{}')
      state.creates.push(body)
      state.active = true
      state.include_wishlist = body.include_wishlist === true
      return { token: TOKEN, created_at: '2026-11-09T10:00:00Z' }
    },
  })
  api.mock('DELETE', `/api/trips/${id}/share-link`, {
    status: 204,
    respond: () => {
      state.active = false
      state.include_wishlist = false
      return null
    },
  })
  return state
}

async function openShareDialog(page: Page) {
  await page.goto(`/trips/${id}`)
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('menuitem', { name: 'Share' }).click()
  return page.getByRole('dialog', { name: 'Share this trip' })
}

test('turning on Copy wishlist before creating a link sends include_wishlist with the create call', async ({ page, api }) => {
  api.signedIn()
  serveSync(api, new FakeSyncServer({ trip, role: 'owner' }))
  api.mock('GET', `/api/trips/${id}/feasibility`, { body: [] })
  const server = mockShareLinkServer(api)

  const dialog = await openShareDialog(page)
  const sw = dialog.getByRole('switch', { name: 'Copy wishlist' })
  await expect(sw).not.toBeChecked()
  await sw.click()
  await expect(sw).toBeChecked()
  expect(server.creates).toEqual([])
  await dialog.getByRole('button', { name: 'Create link' }).click()
  await expect(dialog.getByLabel('Share link')).toHaveValue(/\/shared\/tok_AbC-123$/)
  expect(server.creates).toEqual([{ include_origin: false, include_wishlist: true }])
  await expect(sw).toBeChecked()
})

test('revoking and recreating a link starts with Copy wishlist off again', async ({ page, api }) => {
  api.signedIn()
  serveSync(api, new FakeSyncServer({ trip, role: 'owner' }))
  api.mock('GET', `/api/trips/${id}/feasibility`, { body: [] })
  const server = mockShareLinkServer(api)

  const dialog = await openShareDialog(page)
  const sw = dialog.getByRole('switch', { name: 'Copy wishlist' })
  await sw.click()
  await dialog.getByRole('button', { name: 'Create link' }).click()
  await expect(dialog.getByLabel('Share link')).toBeVisible()
  await expect(sw).toBeChecked()

  await dialog.getByRole('button', { name: 'Revoke link' }).click()
  await expect(dialog.getByRole('button', { name: 'Create link' })).toBeVisible()
  await expect(sw).not.toBeChecked()

  await dialog.getByRole('button', { name: 'Create link' }).click()
  await expect(dialog.getByLabel('Share link')).toBeVisible()
  await expect(sw).not.toBeChecked()
  expect(server.creates).toEqual([
    { include_origin: false, include_wishlist: true },
    { include_origin: false, include_wishlist: false },
  ])
})

test('a signed-in visitor copies a trip from a link created with Copy wishlist on', async ({ page, api }) => {
  const copyId = '22222222-2222-4222-8222-222222222222'
  api.signedIn()
  serveSync(api, new FakeSyncServer({ trip, role: 'owner' }))
  api.mock('GET', `/api/trips/${id}/feasibility`, { body: [] })
  api.mock('GET', `/api/trips/${copyId}/feasibility`, { body: [] })
  const server = mockShareLinkServer(api)
  api.mock('GET', `/api/shared/${TOKEN}`, { body: shared })
  api.mock('POST', `/api/shared/${TOKEN}/copy`, {
    status: 201,
    respond: (req) => {
      server.copies.push(req.postDataJSON())
      // The server decides from the link's stored flag; the client sends only the start date.
      server.copiedWithWishlist.push(server.include_wishlist)
      return { ...trip, id: copyId, role: 'owner' }
    },
  })

  const dialog = await openShareDialog(page)
  await dialog.getByRole('switch', { name: 'Copy wishlist' }).click()
  await dialog.getByRole('button', { name: 'Create link' }).click()
  const url = await dialog.getByLabel('Share link').inputValue()

  await page.goto(new URL(url).pathname)
  await page.getByRole('button', { name: 'Copy to my trips' }).click()
  const copy = page.getByRole('dialog', { name: 'Copy to my trips' })
  await copy.getByLabel('Start date').fill('2027-08-01')
  await copy.getByRole('button', { name: 'Copy trip' }).click()
  await expect(page).toHaveURL(new RegExp(`/trips/${copyId}$`))
  expect(server.copies).toEqual([{ start_date: '2027-08-01' }])
  expect(server.copiedWithWishlist).toEqual([true])
})
