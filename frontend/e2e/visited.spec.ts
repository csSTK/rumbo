import type { Page } from '@playwright/test'
import { expect, test as base } from './fixtures/api'
import { mockMembersPage } from './fixtures/members'
import { countPixels } from './fixtures/pixels'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

/** Every spec of this file fails on a console error, so a map whose worker never loads cannot pass. */
const test = base.extend<{ consoleErrors: string[] }>({
  consoleErrors: [
    async ({ page }, use) => {
      const errors: string[] = []
      page.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
      page.on('pageerror', (e) => errors.push(e.message))
      await use(errors)
      expect(errors.filter((e) => /worker/i.test(e))).toEqual([])
    },
    { auto: true },
  ],
})

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const TRIP_A = 'a1111111-1111-4111-8111-111111111111'

/** The trip whose Members page is opened: "Alpine loop" (Austria and Switzerland). */
const alpine = {
  id: TRIP_ID,
  title: 'Alpine loop',
  start_date: '2026-07-10',
  end_date: '2026-07-18',
  travel_style: 'road_trip',
  vehicle_profile: 'car',
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
  version: 1,
  created_at: '2026-11-09T10:00:00Z',
  updated_at: '2026-11-09T10:00:00Z',
}

const stats = (over: Record<string, unknown>) => ({
  countries: 0,
  places: 0,
  trips: 0,
  nights: 0,
  km_driven: 0,
  km_other: 0,
  first_trip: null,
  latest_trip: null,
  ...over,
})

const madrid = {
  id: 'pm',
  name: 'Madrid',
  lon: -3.7,
  lat: 40.4,
  country: 'ES',
  kind: 'stay',
  years: [2025],
  trip_ids: [TRIP_A],
  visits: [{ trip_id: TRIP_A, day_id: 'dm', date: '2025-05-02' }],
}
const innsbruck = {
  id: 'pi',
  name: 'Innsbruck',
  lon: 11.4,
  lat: 47.3,
  country: 'AT',
  kind: 'stay',
  years: [2026],
  trip_ids: [TRIP_ID],
  visits: [{ trip_id: TRIP_ID, day_id: 'di', date: '2026-07-11' }],
}
const zurich = {
  id: 'pz',
  name: 'Zurich',
  lon: 8.5,
  lat: 47.4,
  country: 'CH',
  kind: 'stay',
  years: [2026],
  trip_ids: [TRIP_ID],
  visits: [{ trip_id: TRIP_ID, day_id: 'dz', date: '2026-07-15' }],
}

const spainTrip = {
  id: TRIP_A,
  name: 'Madrid weekend',
  travel_style: 'city_trip',
  first_date: '2025-05-01',
  last_date: '2025-05-04',
  countries: ['ES'],
  years: [2025],
}
const alpineTrip = {
  id: TRIP_ID,
  name: 'Alpine loop',
  travel_style: 'road_trip',
  first_date: '2026-07-10',
  last_date: '2026-07-18',
  countries: ['AT', 'CH'],
  years: [2026],
}

/** Both trips counted: Spain (2025), Austria and Switzerland (2026). */
const BOTH = {
  years: [2026, 2025],
  stats: stats({
    countries: 3,
    places: 3,
    trips: 2,
    nights: 10,
    km_driven: 420.4,
    km_other: 0,
    first_trip: { trip_id: TRIP_A, name: 'Madrid weekend', date: '2025-05-01' },
    latest_trip: { trip_id: TRIP_ID, name: 'Alpine loop', date: '2026-07-10' },
  }),
  stats_by_year: {
    '2026': stats({ countries: 2, places: 2, trips: 1, nights: 8, km_driven: 420.4 }),
    '2025': stats({ countries: 1, places: 1, trips: 1, nights: 2 }),
  },
  countries: [
    { code: 'ES', years: [2025], trip_ids: [TRIP_A] },
    { code: 'AT', years: [2026], trip_ids: [TRIP_ID] },
    { code: 'CH', years: [2026], trip_ids: [TRIP_ID] },
  ],
  places: [madrid, innsbruck, zurich],
  trips: [spainTrip, alpineTrip],
}

/** The same payload after the Alpine loop is switched off on its Members page: only Madrid counts. */
const SPAIN_ONLY = {
  years: [2025],
  stats: stats({
    countries: 1,
    places: 1,
    trips: 1,
    nights: 2,
    first_trip: { trip_id: TRIP_A, name: 'Madrid weekend', date: '2025-05-01' },
    latest_trip: { trip_id: TRIP_A, name: 'Madrid weekend', date: '2025-05-01' },
  }),
  stats_by_year: {
    '2025': stats({ countries: 1, places: 1, trips: 1, nights: 2 }),
  },
  countries: [{ code: 'ES', years: [2025], trip_ids: [TRIP_A] }],
  places: [madrid],
  trips: [spainTrip],
}

/** Answers the map style host locally, as in tiles.ts, so the world map never waits on the network. */
async function blockTiles(page: Page, { hangTiles = false }: { hangTiles?: boolean } = {}) {
  const state = { tiles: 0 }
  // On the context, not the page: MapLibre's worker fetches the vector tiles, and page routes skip workers.
  await page.context().route('https://tiles.openfreemap.org/**', (route) => {
    if (route.request().url().endsWith('.pbf')) {
      state.tiles++
      // A tile that never answers keeps isStyleLoaded() false, as on a slow network.
      if (hangTiles) return new Promise<void>(() => {})
    }
    return route.request().url().endsWith('/planet')
      ? route.fulfill({
          json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 },
        })
      : route.fulfill({ status: 200, body: '' })
  })
  return state
}

test('shows the countries and stats of both trips, then only the counted trip after switching one off', async ({
  page,
  api,
}) => {
  // Three full page loads (two of them on the Vite dev server with the map chunk) on a loaded box
  // need more than the 30 s default, as in offline.spec.ts.
  test.setTimeout(120_000)
  api.signedIn()
  await blockTiles(page)
  serveSync(api, new FakeSyncServer({ trip: alpine, role: 'owner' }))
  api.mock('GET', `/api/trips/${TRIP_ID}/invites`, { body: [] })

  // The server's answer is read at request time, so a later request sees the switched-off payload.
  let visited: unknown = BOTH
  api.mock('GET', '/api/me/visited', { respond: () => visited })

  mockMembersPage(api, TRIP_ID)
  // The Members page's switch: on until the PATCH turns it off.
  let countInVisited = true
  api.mock('GET', `/api/trips/${TRIP_ID}/members/me`, {
    respond: () => ({ role: 'owner', count_in_visited: countInVisited }),
  })
  api.mock('PATCH', `/api/trips/${TRIP_ID}/members/me`, {
    respond: (request) => {
      countInVisited = (request.postDataJSON() as { count_in_visited: boolean }).count_in_visited
      return { role: 'owner', count_in_visited: countInVisited }
    },
  })

  // Both trips counted: the stats, the two countries and their trips.
  await page.goto('/visited')
  await expect(page.getByRole('heading', { name: "Where I've been" })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Spain', exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Austria', exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Switzerland', exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: /Alpine loop/ })).toHaveCount(2)
  await expect(page.getByRole('definition')).toHaveText([
    '3',
    '3',
    '2',
    '10',
    '420 km',
    '0 km',
    /Madrid weekend/,
    /Alpine loop/,
  ])

  // Switch the Alpine loop off on its Members page.
  await page.goto(`/trips/${TRIP_ID}/members`)
  const alpineSwitch = page.getByRole('switch', { name: "Count in Where I've been" })
  // The switch is disabled until the member's own setting has loaded; wait for that, then click.
  await expect(alpineSwitch).toBeEnabled()
  await expect(alpineSwitch).toBeChecked()
  visited = SPAIN_ONLY
  // Wait for the PATCH itself, then assert the retried state (the switch follows the pending mutation).
  const patched = page.waitForResponse(
    (response) => response.request().method() === 'PATCH' && response.url().endsWith(`/api/trips/${TRIP_ID}/members/me`),
  )
  await alpineSwitch.click()
  expect((await patched).status()).toBe(200)
  await expect(alpineSwitch).toBeEnabled()
  await expect(alpineSwitch).not.toBeChecked()

  // /visited now shows only the Madrid weekend: its country and its counts, none of the Alpine loop.
  await page.goto('/visited')
  await expect(page.getByRole('heading', { name: 'Spain', exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Austria', exact: true })).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Switzerland', exact: true })).toHaveCount(0)
  await expect(page.getByRole('link', { name: /Alpine loop/ })).toHaveCount(0)
  await expect(page.getByRole('definition')).toHaveText([
    '1',
    '1',
    '1',
    '2',
    '0 km',
    '0 km',
    /Madrid weekend/,
    /Madrid weekend/,
  ])
})

test('a visited page opened offline shows the last result as possibly outdated', async ({
  page,
  context,
  api,
}) => {
  api.signedIn()
  await blockTiles(page)
  serveSync(api, new FakeSyncServer({ trip: alpine, role: 'owner' }))
  api.mock('GET', '/api/me/visited', { body: SPAIN_ONLY })

  // The chromium project has no service worker, so nothing keeps MapLibre's worker script on the device
  // while offline (the built app precaches it, see pwa-offline-map.spec.ts). Replay it from the first
  // online answer, as the precache would, so the map created while offline still starts.
  let workerScript: { body: Buffer; contentType: string } | undefined
  await page.context().route('**/maplibre-gl-worker*', async (route) => {
    if (workerScript) return route.fulfill({ status: 200, ...workerScript })
    const response = await route.fetch()
    workerScript = { body: await response.body(), contentType: response.headers()['content-type'] ?? 'text/javascript' }
    return route.fulfill({ response, body: workerScript.body })
  })

  // Online: the page loads and stores the payload on this device.
  await page.goto('/visited')
  await expect(page.getByRole('heading', { name: 'Spain', exact: true })).toBeVisible()
  await expect(page.getByText(/may be outdated/)).toHaveCount(0)

  // Offline, without a network reload (the chromium project has no service worker, so the app shell
  // cannot load from a reload while offline): leave the page in-app and come back through Home.
  // Playwright still answers routed requests while the context is offline, so the /api calls are
  // aborted here as a real network would fail them.
  let offline = false
  await page.route('**/api/**', (route) => (offline ? route.abort('internetdisconnected') : route.fallback()))
  await page.getByRole('link', { name: 'Back' }).click()
  await expect(page.getByRole('link', { name: "Where I've been" })).toBeVisible()

  offline = true
  await context.setOffline(true)
  await expect(page.getByText("You're offline")).toBeVisible()

  await page.getByRole('link', { name: "Where I've been" }).click()
  await expect(page.getByRole('heading', { name: "Where I've been" })).toBeVisible()
  await expect(page.getByText(/may be outdated/)).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Spain', exact: true })).toBeVisible()
  await expect(page.getByRole('definition').first()).toHaveText('1')

  offline = false
  await context.setOffline(false)
})

test('the world map loads vector tiles through its worker', async ({ page, api }) => {
  api.signedIn()
  const state = await blockTiles(page)
  api.mock('GET', '/api/me/visited', { body: BOTH })
  await page.goto('/visited')
  await expect(page.getByRole('heading', { name: 'Austria', exact: true })).toBeVisible()
  // Only MapLibre's worker requests vector tiles, so a tile request proves a worker round trip.
  await expect.poll(() => state.tiles, { timeout: 30_000 }).toBeGreaterThan(0)
})

test('the places are painted while the map tiles never load', async ({ page, api }) => {
  api.signedIn()
  const state = await blockTiles(page, { hangTiles: true })
  api.mock('GET', '/api/me/visited', { body: BOTH })
  await page.goto('/visited')
  await expect(page.getByRole('heading', { name: 'Austria', exact: true })).toBeVisible()
  await expect.poll(() => state.tiles, { timeout: 30_000 }).toBeGreaterThan(0)
  // Place markers are map layers (opaque accent circles), so their pixels show the layers were added
  // although the style never reports itself loaded.
  await expect
    .poll(() => countPixels(page, page.locator('.visited-map'), 'var(--color-accent)', { only: '.visited-map' }), { timeout: 30_000 })
    .toBeGreaterThan(30)
})

test('a year chip narrows the stats, countries and trips to that year', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  api.mock('GET', '/api/me/visited', { body: BOTH })

  await page.goto('/visited')
  await expect(page.getByRole('heading', { name: 'Austria', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true')

  await page.getByRole('button', { name: '2025' }).click()
  await expect(page.getByRole('button', { name: '2025' })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('heading', { name: 'Spain', exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Austria', exact: true })).toHaveCount(0)
  await expect(page.getByRole('link', { name: /Alpine loop/ })).toHaveCount(0)
  await expect(page.getByRole('definition').first()).toHaveText('1')
  await expect(page.getByRole('definition').nth(3)).toHaveText('2')

  await page.getByRole('button', { name: 'All' }).click()
  await expect(page.getByRole('heading', { name: 'Austria', exact: true })).toBeVisible()
  await expect(page.getByRole('definition').first()).toHaveText('3')
})

test('a trip in the country list opens that trip', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip: alpine, role: 'owner' })
  server.addDay('di', TRIP_ID, 0)
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', '/api/me/visited', { body: BOTH })

  await page.goto('/visited')
  await page.getByRole('link', { name: /Alpine loop/ }).first().click()
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}$`))
  await expect(page.getByRole('heading', { name: 'Alpine loop' })).toBeVisible()
})

test('the link a tapped place opens (?day=) shows that day of the trip', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip: alpine, role: 'owner' })
  server.addDay('di', TRIP_ID, 0)
  server.addDay('dz', TRIP_ID, 1)
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })

  await page.goto(`/trips/${TRIP_ID}?day=dz`)
  await expect(page.getByRole('button', { name: /Day 2/ }).first()).toHaveAttribute('aria-expanded', 'true')
})

test('the empty page links to the trip list, and Home links to the page', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  api.mock('GET', '/api/me/visited', {
    body: { years: [], stats: stats({}), stats_by_year: {}, countries: [], places: [], trips: [] },
  })

  await page.goto('/')
  await page.getByRole('link', { name: "Where I've been" }).click()
  await expect(page).toHaveURL(/\/visited$/)
  await expect(page.getByText('Nothing here yet')).toBeVisible()
  await page.getByRole('link', { name: 'Plan a trip' }).click()
  await expect(page).toHaveURL(/\/$/)
  await expect(page.getByRole('link', { name: "Where I've been" })).toBeVisible()
})
