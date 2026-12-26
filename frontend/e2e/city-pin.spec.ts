import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: '2027-07-12', end_date: '2027-07-14', travel_style: 'city_trip', vehicle_profile: null,
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null, cover_image_url: null,
  version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

function backend(api: Parameters<typeof serveSync>[0]) {
  api.signedIn()
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addPlace('p-lis', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-por', 'Porto', -8.61, 41.15)
  server.addStay('A', TRIP_ID, 0, 'p-lis', 2)
  server.addStay('B', TRIP_ID, 1, 'p-por', 1)
  server.addDay('d1', TRIP_ID, 0, 'A')
  server.addDay('d2', TRIP_ID, 1, 'A')
  server.addDay('d3', TRIP_ID, 2, 'B')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [] })
  api.mock('POST', `/api/trips/${TRIP_ID}/legs/recompute`, { body: [] })
}

test.use({ viewport: { width: 1280, height: 800 } })

test('pressing Enter on a city pin opens that city and its days', async ({ page, api }) => {
  backend(api)
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 } })
      : route.fulfill({ status: 200, body: '' }),
  )
  await page.goto(`/trips/${TRIP_ID}`)
  await expect(page.locator('section[data-stay-id="B"]')).not.toHaveAttribute('data-open')
  // The folded Trip overview bar does not touch the readiness line below it.
  const bar = await page.getByRole('button', { name: /^Trip overview/ }).boundingBox()
  const readiness = await page.locator('.readiness').first().boundingBox()
  expect(readiness!.y - (bar!.y + bar!.height)).toBeGreaterThan(8)
  const pin = page.locator('.trip-map__marker[data-marker-id="stay-B"]')
  await pin.focus()
  await page.keyboard.press('Enter')
  await expect(page.locator('section[data-stay-id="B"]')).toHaveAttribute('data-open', 'true')
  await expect(page.locator('section[data-stay-id="B"]').getByRole('button', { name: 'Day 3', exact: true })).toBeVisible()
  await expect(page.locator('section[data-stay-id="A"]')).not.toHaveAttribute('data-open')
  await expect(pin).toHaveAttribute('data-active', '')
  // The pins were rebuilt for the new highlight: focus is on the new pin, and shows its own ring beside the active halo.
  await expect(pin).toBeFocused()
  await expect(pin).toHaveCSS('outline-style', 'solid')
})

test('a pressed city pin shows feedback without moving', async ({ page, api }) => {
  backend(api)
  await page.goto(`/trips/${TRIP_ID}`)
  const pin = page.locator('.trip-map__marker[data-marker-id="stay-B"]')
  await expect(pin).toBeVisible()
  // The map settles on its fit first.
  let previous = ''
  await expect.poll(async () => {
    const now = JSON.stringify(await pin.boundingBox())
    const settled = now === previous
    previous = now
    return settled
  }).toBe(true)
  const before = (await pin.boundingBox())!
  // The press ring exists and is hidden at rest.
  const ring = () => pin.evaluate((el) => ({ content: getComputedStyle(el, '::before').content, opacity: getComputedStyle(el, '::before').opacity }))
  await expect.poll(async () => (await ring()).content).not.toBe('none')
  await expect.poll(async () => (await ring()).opacity).toBe('0')
  await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2)
  await page.mouse.down()
  await expect.poll(async () => (await ring()).opacity).toBe('1')
  const during = (await pin.boundingBox())!
  expect(during).toEqual(before)
  await page.mouse.up()
  await expect.poll(async () => (await ring()).opacity).toBe('0')
})
