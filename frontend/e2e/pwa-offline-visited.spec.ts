import type { Response } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

// Built app + service worker: the countries chunk of "Where I've been" is not precached, but it is
// cached at runtime once /visited was opened online, so the country fill also loads offline.

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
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
const VISITED = {
  years: [2025],
  stats: { countries: 1, places: 1, trips: 1, nights: 2, km_driven: 0, km_other: 0, first_trip: null, latest_trip: null },
  stats_by_year: {},
  countries: [{ code: 'ES', years: [2025], trip_ids: [TRIP_ID] }],
  places: [{ id: 'a', name: 'Madrid', lon: -3.7, lat: 40.4, country: 'ES', kind: 'stay', years: [2025], trip_ids: [TRIP_ID], visits: [] }],
  trips: [],
}

const countriesEntries = (page: import('@playwright/test').Page) =>
  page.evaluate(async () => (await (await caches.open('rumbo-countries')).keys()).map((r) => r.url))

test('the countries chunk is cached at runtime online and served from the worker offline', async ({ page, context, api }) => {
  api.signedIn()
  serveSync(api, new FakeSyncServer({ trip, role: 'owner' }))
  api.mock('GET', '/api/me/visited', { body: VISITED })
  await context.route('https://tiles.openfreemap.org/**', (route) => route.abort('internetdisconnected'))

  await page.goto('/')
  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.reload()
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)

  // Online: the chunk is fetched through the worker and stored in its own cache.
  await page.goto('/visited')
  await expect(page.getByRole('heading', { name: "Where I've been" })).toBeVisible()
  await expect.poll(() => countriesEntries(page), { timeout: 30_000 }).toHaveLength(1)
  expect((await countriesEntries(page))[0]).toMatch(/\/countries110m-[^/]+\.js$/)

  // It is not part of the precache.
  const precached = await page.evaluate(async () => {
    const names = (await caches.keys()).filter((n) => n.includes('precache'))
    const urls = await Promise.all(names.map(async (n) => (await (await caches.open(n)).keys()).map((r) => r.url)))
    return urls.flat()
  })
  expect(precached.length).toBeGreaterThan(0)
  expect(precached.some((u) => u.includes('countries110m'))).toBe(false)

  // Offline reload: the chunk comes from the worker's cache.
  await context.setOffline(true)
  const served: Response[] = []
  page.on('response', (r) => {
    if (/\/countries110m-[^/]+\.js$/.test(r.url())) served.push(r)
  })
  await page.goto('/visited')
  await expect(page.getByRole('heading', { name: "Where I've been" })).toBeVisible()
  await expect.poll(() => served.filter((r) => r.ok()).length, { timeout: 30_000 }).toBeGreaterThan(0)
  expect(served.every((r) => r.fromServiceWorker())).toBe(true)
})
