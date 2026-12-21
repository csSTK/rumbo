import type { BrowserContext, Page, Response } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

// Built app + service worker. The tile host is replaced by a deterministic fake that counts
// every request that reaches the "network".

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const HOST = 'https://tiles.openfreemap.org'
const trip = {
  id: TRIP_ID,
  title: 'Portugal',
  start_date: null,
  end_date: null,
  travel_style: 'road_trip',
  vehicle_profile: 'car',
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
}

// A valid vector tile: 40 empty "water" layers (name + version), a few hundred bytes.
const LAYER = Buffer.from([0x1a, 0x09, 0x0a, 0x05, 0x77, 0x61, 0x74, 0x65, 0x72, 0x78, 0x02])
const TILE = Buffer.concat(Array.from({ length: 40 }, () => LAYER))

/** Answers the tile host; `online` false makes it fail like a dead network. Returns request URLs. */
async function fakeTileHost(context: BrowserContext) {
  const state = { online: true, tilejsonStatus: 200, tilejsonGate: null as Promise<void> | null, tilePath: 'test', requests: [] as string[] }
  await context.route(`${HOST}/**`, async (route) => {
    const url = route.request().url()
    if (!state.online) return route.abort('internetdisconnected')
    state.requests.push(url)
    if (url.startsWith(`${HOST}/planet/old/`)) return route.fulfill({ status: 404, headers: { 'access-control-allow-origin': '*' } })
    if (url === `${HOST}/planet`) {
      if (state.tilejsonGate) await state.tilejsonGate
      if (state.tilejsonStatus !== 200) return route.fulfill({ status: state.tilejsonStatus, headers: { 'access-control-allow-origin': '*' } })
      return route.fulfill({
        json: { tilejson: '3.0.0', tiles: [`${HOST}/planet/${state.tilePath}/{z}/{x}/{y}.pbf`], minzoom: 0, maxzoom: 14 },
        headers: { 'access-control-allow-origin': '*' },
      })
    }
    return route.fulfill({
      status: 200,
      body: TILE,
      contentType: 'application/x-protobuf',
      headers: { 'access-control-allow-origin': '*' },
    })
  })
  return state
}

const cachedTiles = (page: Page) =>
  page.evaluate(async () => (await (await caches.open('rumbo-tiles')).keys()).length)

test('a downloaded corridor renders offline from the tile cache; size is shown and removable', async ({
  page,
  context,
  api,
}) => {
  api.signedIn()
  const host = await fakeTileHost(context)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-s2', 'Sintra', -9.38, 38.8)
  server.addStop('s1', 'd1', 0, 'p-s1')
  server.addStop('s2', 'd1', 1, 'p-s2')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  let offline = false
  await page.route('**/api/**', (route) => (offline ? route.abort('internetdisconnected') : route.fallback()))

  await page.goto('/')
  await expect(page.getByRole('link', { name: /Portugal/ })).toBeVisible()
  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.reload()
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
  await page.getByRole('link', { name: /Portugal/ }).click()

  // Download while online: an estimate first, then progress, then the stored size.
  // On desktop the offline control lives in the header overflow menu.
  await page.getByRole('button', { name: 'More' }).click()
  await expect(page.getByText(/\d+ tiles, about/)).toBeVisible()
  await page.getByRole('button', { name: 'Make available offline' }).click()
  // The corridor download (~116 tiles) can run long under CI load: wait explicitly for it.
  await expect(page.getByText(/Available offline/)).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText(/Available offline · \d+ KB/)).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText(/Device storage/)).toBeVisible()
  const stored = await cachedTiles(page)
  expect(stored).toBeGreaterThan(50)

  // Offline cold start: the map's own tile requests are answered from the cache.
  offline = true
  host.online = false
  await context.setOffline(true)
  const networkBefore = host.requests.length
  const served: Response[] = []
  page.on('response', (r) => {
    if (r.url().startsWith(`${HOST}/planet/test/`)) served.push(r)
  })
  await page.goto(`/trips/${TRIP_ID}`)
  await expect(page.getByRole('heading', { level: 1, name: 'Portugal' })).toBeVisible()
  await page.getByRole('button', { name: 'More' }).click()
  await expect.poll(() => served.filter((r) => r.ok()).length, { timeout: 15_000 }).toBeGreaterThan(0)
  expect(served.every((r) => r.fromServiceWorker())).toBe(true)
  expect(host.requests.length).toBe(networkBefore) // nothing reached the tile host

  // A tile outside the corridor is not there.
  const far = await page.evaluate(async (url) => {
    try {
      return (await fetch(url)).ok
    } catch {
      return 'failed'
    }
  }, `${HOST}/planet/test/14/1/1.pbf`)
  expect(far).toBe('failed')

  // Remove: the tiles are gone from the cache, and downloading again is off while offline.
  // The removal can run long under CI load: wait explicitly for each state.
  await expect(page.getByText(/Available offline/)).toBeVisible({ timeout: 30_000 })
  await page.getByRole('button', { name: 'Remove offline map' }).click()
  await expect(page.getByRole('button', { name: 'Make available offline' })).toBeDisabled({ timeout: 30_000 })
  await expect(page.getByText('Connect to the internet to download the map.')).toBeVisible({ timeout: 30_000 })
  expect(await cachedTiles(page)).toBe(0)
})

/** Signed-in trip page with the service worker controlling it; the map shows the trip's two stops. */
async function openTripWithWorker(page: Page, api: Parameters<typeof serveSync>[0]) {
  api.signedIn()
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-s2', 'Sintra', -9.38, 38.8)
  server.addStop('s1', 'd1', 0, 'p-s1')
  server.addStop('s2', 'd1', 1, 'p-s2')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  await page.goto('/')
  await expect(page.getByRole('link', { name: /Portugal/ })).toBeVisible()
  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.reload()
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
}

const tilejsonEntry = (page: Page) =>
  page.evaluate(async (url) => {
    const hit = await (await caches.open('rumbo-tiles')).match(url)
    return hit ? await hit.text() : null
  }, `${HOST}/planet`)

test('a stale cached TileJSON is replaced online and the map uses the current tile path', async ({
  page,
  context,
  api,
}) => {
  const host = await fakeTileHost(context)
  await openTripWithWorker(page, api)
  await page.evaluate(async (url) => {
    const stale = { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/planet/old/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 }
    await (await caches.open('rumbo-tiles')).put(
      url,
      new Response(JSON.stringify(stale), { headers: { 'content-type': 'application/json' } }),
    )
  }, `${HOST}/planet`)

  host.requests.length = 0
  await page.goto(`/trips/${TRIP_ID}`)
  await expect(page.getByRole('heading', { level: 1, name: 'Portugal' })).toBeVisible()
  await expect.poll(() => host.requests.some((u) => u.startsWith(`${HOST}/planet/test/`)), { timeout: 15_000 }).toBe(true)
  expect(host.requests).toContain(`${HOST}/planet`)
  expect(host.requests.some((u) => u.startsWith(`${HOST}/planet/old/`))).toBe(false)
  await expect.poll(() => tilejsonEntry(page)).toContain('/planet/test/')
})

test('the TileJSON is served from the cache when the network is down', async ({ page, context, api }) => {
  const host = await fakeTileHost(context)
  await openTripWithWorker(page, api)
  await page.evaluate(async (url) => {
    const json = { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/planet/test/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 }
    await (await caches.open('rumbo-tiles')).put(
      url,
      new Response(JSON.stringify(json), { headers: { 'content-type': 'application/json' } }),
    )
  }, `${HOST}/planet`)
  host.online = false
  const body = await page.evaluate(async (url) => (await fetch(url)).json(), `${HOST}/planet`)
  expect(body.tiles[0]).toContain('/planet/test/')
})

test('loading the map online does not create a TileJSON cache entry', async ({ page, context, api }) => {
  const host = await fakeTileHost(context)
  await openTripWithWorker(page, api)
  host.requests.length = 0
  await page.goto(`/trips/${TRIP_ID}`)
  await expect(page.getByRole('heading', { level: 1, name: 'Portugal' })).toBeVisible()
  await expect.poll(() => host.requests.some((u) => u.startsWith(`${HOST}/planet/test/`)), { timeout: 15_000 }).toBe(true)
  expect(host.requests).toContain(`${HOST}/planet`)
  expect(await tilejsonEntry(page)).toBeNull()
  expect(await cachedTiles(page)).toBe(0)
})

const TILEJSON_CACHED = { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/planet/cached/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 }

test('a 500 TileJSON answer is replaced by the cached copy and the map requests the cached tile path', async ({ page, context, api }) => {
  const host = await fakeTileHost(context)
  await openTripWithWorker(page, api)
  await page.evaluate(async ([url, json]) => {
    await (await caches.open('rumbo-tiles')).put(url, new Response(JSON.stringify(json), { headers: { 'content-type': 'application/json' } }))
  }, [`${HOST}/planet`, TILEJSON_CACHED] as const)
  host.tilejsonStatus = 500
  host.requests.length = 0
  await page.goto(`/trips/${TRIP_ID}`)
  await expect(page.getByRole('heading', { level: 1, name: 'Portugal' })).toBeVisible()
  await expect.poll(() => host.requests.some((u) => u.startsWith(`${HOST}/planet/cached/`)), { timeout: 15_000 }).toBe(true)
  expect(host.requests.some((u) => u.startsWith(`${HOST}/planet/test/`))).toBe(false)
})

test('a 500 TileJSON answer is passed through when no cached copy exists', async ({ page, context, api }) => {
  const host = await fakeTileHost(context)
  await openTripWithWorker(page, api)
  host.tilejsonStatus = 500
  const status = await page.evaluate(async (url) => (await fetch(url)).status, `${HOST}/planet`)
  expect(status).toBe(500)
})

test('a TileJSON answer in flight does not recreate the entry after the offline map is removed', async ({ page, context, api }) => {
  const host = await fakeTileHost(context)
  await openTripWithWorker(page, api)
  await page.evaluate(async ([url, json]) => {
    await (await caches.open('rumbo-tiles')).put(url, new Response(JSON.stringify(json), { headers: { 'content-type': 'application/json' } }))
  }, [`${HOST}/planet`, TILEJSON_CACHED] as const)
  let release!: () => void
  host.tilejsonGate = new Promise<void>((resolve) => (release = resolve))
  const inFlight = page.evaluate(async (url) => (await fetch(url)).status, `${HOST}/planet`)
  await expect.poll(() => host.requests.includes(`${HOST}/planet`)).toBe(true)
  // Remove offline map: the last map is deleted while the request is still open.
  await page.evaluate(async (url) => {
    await (await caches.open('rumbo-tiles')).delete(url)
  }, `${HOST}/planet`)
  release()
  expect(await inFlight).toBe(200)
  await expect.poll(() => tilejsonEntry(page)).toBeNull()
  expect(await cachedTiles(page)).toBe(0)
})

test('a corridor downloaded under an old tile template shows outdated with Update after the template changes and then renders offline from the new tile path', async ({
  page,
  context,
  api,
}) => {
  const host = await fakeTileHost(context)
  await openTripWithWorker(page, api)
  await page.goto(`/trips/${TRIP_ID}`)
  await expect(page.getByRole('heading', { level: 1, name: 'Portugal' })).toBeVisible()
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('button', { name: 'Make available offline' }).click()
  await expect(page.getByText(/Available offline · \d+ KB/)).toBeVisible({ timeout: 30_000 })
  expect(host.requests.some((u) => u.startsWith(`${HOST}/planet/test/`) && u.endsWith('.pbf'))).toBe(true)

  // The tile host moves its tiles: a reload online sees the new template and the trip is incomplete.
  host.tilePath = 'moved'
  host.requests.length = 0
  await page.goto(`/trips/${TRIP_ID}`)
  await expect(page.getByRole('heading', { level: 1, name: 'Portugal' })).toBeVisible()
  await page.getByRole('button', { name: 'More' }).click()
  const resume = page.getByRole('button', { name: 'Update offline map' })
  await expect(resume).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText(/Offline map outdated/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Resume download' })).toHaveCount(0)
  await expect(page.getByText(/Available offline/)).toHaveCount(0)

  // Update fetches the corridor under the new tile URLs.
  host.requests.length = 0
  await resume.click()
  await expect(page.getByText(/Available offline · \d+ KB/)).toBeVisible({ timeout: 30_000 })
  expect(host.requests.filter((u) => u.startsWith(`${HOST}/planet/moved/`) && u.endsWith('.pbf')).length).toBeGreaterThan(50)

  // Offline cold start: the map's tiles come from the cache under the new path.
  host.online = false
  await context.setOffline(true)
  const served: Response[] = []
  page.on('response', (r) => {
    if (r.url().startsWith(`${HOST}/planet/`) && r.url().endsWith('.pbf')) served.push(r)
  })
  await page.goto(`/trips/${TRIP_ID}`)
  await expect(page.getByRole('heading', { level: 1, name: 'Portugal' })).toBeVisible()
  await expect.poll(() => served.filter((r) => r.ok()).length, { timeout: 15_000 }).toBeGreaterThan(0)
  expect(served.every((r) => r.fromServiceWorker())).toBe(true)
  expect(served.filter((r) => r.ok()).every((r) => r.url().startsWith(`${HOST}/planet/moved/`))).toBe(true)
})

test('the built app starts the map worker from the precache on /visited while offline', async ({ page, context, api }) => {
  const host = await fakeTileHost(context)
  const errors: string[] = []
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
  page.on('pageerror', (e) => errors.push(e.message))
  api.signedIn()
  serveSync(api, new FakeSyncServer({ trip, role: 'owner' }))
  api.mock('GET', '/api/me/visited', {
    body: {
      years: [2025],
      stats: { countries: 1, places: 1, trips: 1, nights: 2, km_driven: 0, km_other: 0, first_trip: null, latest_trip: null },
      stats_by_year: {},
      countries: [{ code: 'ES', years: [2025], trip_ids: [TRIP_ID] }],
      places: [
        { id: 'a', name: 'Lisbon', lon: -9.14, lat: 38.72, country: 'ES', kind: 'stay', years: [2025], trip_ids: [TRIP_ID], visits: [] },
        { id: 'b', name: 'Sintra', lon: -9.38, lat: 38.8, country: 'ES', kind: 'stay', years: [2025], trip_ids: [TRIP_ID], visits: [] },
      ],
      trips: [],
    },
  })
  await page.goto('/')
  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.reload()
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
  await context.setOffline(true)
  await page.goto('/visited')
  await expect(page.getByRole('heading', { name: "Where I've been" })).toBeVisible()
  // Vector tiles are requested by MapLibre's worker only: a tile request proves a worker round trip.
  await expect.poll(() => host.requests.some((u) => u.endsWith('.pbf')), { timeout: 30_000 }).toBe(true)
  expect(errors.filter((e) => /worker/i.test(e))).toEqual([])
})
