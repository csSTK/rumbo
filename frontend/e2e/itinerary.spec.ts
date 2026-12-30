import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { setPlanView } from './fixtures/planView'
import { countPixels } from './fixtures/pixels'
import { rowOffsetInScroller } from './fixtures/rowAtTop'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: '2027-07-12', end_date: '2027-07-14', travel_style: 'road_trip',
  vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 } })
      : route.fulfill({ status: 200, body: '' }),
  )
}

function backend(api: Parameters<typeof serveSync>[0], role: 'owner' | 'viewer' = 'owner') {
  api.signedIn()
  const server = new FakeSyncServer({ trip: { ...trip, role }, role })
  server.addPlace('p-lis', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-por', 'Porto', -8.61, 41.15)
  server.addStay('A', TRIP_ID, 0, 'p-lis', 2)
  server.addStay('B', TRIP_ID, 1, 'p-por', 1)
  server.addDay('d1', TRIP_ID, 0, 'A')
  server.addDay('d2', TRIP_ID, 1, 'A')
  server.addDay('d3', TRIP_ID, 2, 'B')
  server.addStop('s1', 'd1', 0, 'p-lis')
  server.addStop('s2', 'd1', 1, 'p-por')
  server.addLodging('l1', TRIP_ID, 'p-lis')
  server.days.find((d) => d.id === 'd1')!.lodging_id = 'l1'
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [] })
  api.mock('POST', `/api/trips/${TRIP_ID}/legs/recompute`, { body: [] })
  return server
}

test('the trip is one itinerary: readiness, stay sections, day rows and a transfer bar, no day pills', async ({ page, api }) => {
  backend(api)
  await blockTiles(page)
  await setPlanView(page, TRIP_ID, 'days')
  await page.clock.setFixedTime('2027-06-01T08:00:00Z') // before the trip: the plan, not Today
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await expect(sheet.getByText('33% planned')).toBeVisible() // 1 of 2 nights covered, 0 of 1 transfers: 1 of 3
  await expect(sheet.getByRole('group', { name: 'Stay Lisbon' })).toBeVisible()
  await expect(sheet.getByRole('group', { name: 'Stay Porto' })).toBeVisible()
  await expect(sheet.getByRole('group', { name: 'Transfer from Lisbon to Porto' })).toBeVisible()
  await expect(sheet.getByRole('tab')).toHaveCount(0)

  // Tapping a day opens it in place as a timeline; only one day is open at a time.
  const day1 = sheet.getByRole('button', { name: 'Day 1', exact: true })
  const day2 = sheet.getByRole('button', { name: 'Day 2', exact: true })
  await expect(day1).toHaveAttribute('aria-expanded', 'false')
  await day1.click()
  await expect(day1).toHaveAttribute('aria-expanded', 'true')
  await expect(sheet.getByRole('list', { name: 'Timeline of Day 1' }).locator('.stop-row')).toHaveCount(2)
  await day2.click()
  await expect(day1).toHaveAttribute('aria-expanded', 'false')
  await expect(sheet.getByRole('list', { name: 'Timeline of Day 2' })).toBeVisible()
  await expect(sheet.getByRole('list', { name: 'Timeline of Day 1' })).toHaveCount(0)
})

test.describe('opened day row', () => {
test.use({ reducedMotion: 'reduce' })

test('sits at the top edge of the scroll area, with stays', async ({ page, api }) => {
  backend(api)
  await blockTiles(page)
  await setPlanView(page, TRIP_ID, 'days')
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 2', exact: true }).click()
  await expect(sheet.getByRole('list', { name: 'Timeline of Day 2' })).toBeVisible()
  const row = sheet.locator('.day-row[data-open]')
  await expect(async () => {
    const { offset, scroller } = await rowOffsetInScroller(row)
    expect(Math.abs(offset), `row offset in ${scroller}`).toBeLessThanOrEqual(1)
  }).toPass({ timeout: 3000 })
})

test('sits at the top edge of the scroll area, without stays', async ({ page, api }) => {
  api.signedIn()
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addDay('d2', TRIP_ID, 1)
  server.addDay('d3', TRIP_ID, 2)
  server.addPlace('p-lis', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-sin', 'Sintra', -9.38, 38.8)
  server.addStop('s1', 'd1', 0, 'p-lis')
  server.addStop('s2', 'd1', 1, 'p-sin')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [] })
  await blockTiles(page)
  await setPlanView(page, TRIP_ID, 'days')
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await expect(sheet.getByRole('list', { name: 'Timeline of Day 1' })).toBeVisible()
  const row = sheet.locator('.day-row[data-open]')
  await expect(async () => {
    const { offset, scroller } = await rowOffsetInScroller(row)
    expect(Math.abs(offset), `row offset in ${scroller}`).toBeLessThanOrEqual(1)
  }).toPass({ timeout: 3000 })
})

})

test('more for this day holds the day tools and stays closed until opened', async ({ page, api }) => {
  backend(api)
  await blockTiles(page)
  await setPlanView(page, TRIP_ID, 'days')
  await page.clock.setFixedTime('2027-06-01T08:00:00Z')
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  const more = sheet.getByRole('button', { name: 'More for this day' })
  await expect(more).toHaveAttribute('aria-expanded', 'false')
  await expect(sheet.getByRole('button', { name: 'Optimise order' })).toBeHidden()
  await more.click()
  await expect(more).toHaveAttribute('aria-expanded', 'true')
  await expect(sheet.getByRole('button', { name: 'Optimise order' })).toBeVisible()
  await expect(sheet.getByRole('button', { name: 'Delete day' })).toBeVisible()
})

test('an opened empty day offers Add stop, Ideas and Explore to an editor', async ({ page, api }) => {
  backend(api)
  await blockTiles(page)
  await setPlanView(page, TRIP_ID, 'days')
  await page.clock.setFixedTime('2027-06-01T08:00:00Z')
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 2', exact: true }).click()
  const timeline = sheet.getByRole('list', { name: 'Timeline of Day 2' })
  await expect(timeline.getByRole('searchbox', { name: 'Search places' })).toBeVisible()
  await expect(timeline.getByRole('button', { name: 'Ideas' })).toBeVisible()
  await expect(sheet.getByRole('button', { name: /Explore|Campsite|Charging/ }).first()).toBeVisible()
})

test('a viewer reads the itinerary and gets no editing controls', async ({ page, api }) => {
  backend(api, 'viewer')
  await blockTiles(page)
  await setPlanView(page, TRIP_ID, 'days')
  await page.clock.setFixedTime('2027-06-01T08:00:00Z')
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await expect(sheet.getByRole('list', { name: 'Timeline of Day 1' }).locator('.stop-row')).toHaveCount(2)
  await expect(sheet.getByRole('button', { name: 'Add day' })).toHaveCount(0)
  await expect(sheet.getByRole('button', { name: 'More nights in Lisbon' })).toHaveCount(0)
  await sheet.getByRole('button', { name: 'More for this day' }).click()
  await expect(sheet.getByRole('button', { name: 'Delete day' })).toHaveCount(0)
  await expect(sheet.getByRole('button', { name: 'Optimise order' })).toHaveCount(0)
})

test('Today opens the plan on the itinerary with no day open', async ({ page, api }) => {
  backend(api)
  await blockTiles(page)
  await setPlanView(page, TRIP_ID, 'days')
  await page.clock.setFixedTime('2027-07-13T08:00:00Z') // inside the trip dates: lands on Today
  await page.goto(`/trips/${TRIP_ID}`)
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}/today$`))
  await page.locator('.trip-rail').getByRole('link', { name: 'Plan' }).click()
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}\\?overview=true$`))
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await expect(sheet.getByRole('button', { name: 'Day 1', exact: true })).toHaveAttribute('aria-expanded', 'false')
  await sheet.getByRole('button', { name: 'Day 2', exact: true }).click()
  await expect(sheet.getByRole('list', { name: 'Timeline of Day 2' })).toBeVisible()
})

test.describe('desktop', () => {
  test.use({ viewport: { width: 1280, height: 800 } })

  test('Expand shows the list and the opened day side by side and is remembered per device', async ({ page, api }) => {
    backend(api)
    await blockTiles(page)
    await setPlanView(page, TRIP_ID, 'days')
    await page.clock.setFixedTime('2027-06-01T08:00:00Z')
    await page.goto(`/trips/${TRIP_ID}`)
    const expand = page.getByRole('button', { name: 'Expand panel' })
    await expect(expand).toHaveAttribute('aria-expanded', 'false')
    await expect(page.getByRole('region', { name: 'Day details' })).toHaveCount(0)
    await expand.click()
    await page.getByRole('region', { name: 'Day plan' }).getByRole('button', { name: 'Day 1', exact: true }).click()
    await expect(page.getByRole('region', { name: 'Day details' }).getByRole('list', { name: 'Timeline of Day 1' })).toBeVisible()

    await page.reload()
    await expect(page.getByRole('button', { name: 'Collapse panel' })).toHaveAttribute('aria-expanded', 'true')
    await page.getByRole('button', { name: 'Collapse panel' }).click()
    await expect(page.getByRole('region', { name: 'Day details' })).toHaveCount(0)
  })
})

test('the route line is painted while the map tiles never load', async ({ page, api }) => {
  backend(api)
  // A TileJSON that never answers keeps isStyleLoaded() false for good, as on a slow network.
  await page.context().route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet') ? new Promise<void>(() => {}) : route.fulfill({ status: 200, body: '' }),
  )
  await page.clock.setFixedTime('2027-06-01T08:00:00Z')
  await page.goto(`/trips/${TRIP_ID}`)
  await expect(page.getByRole('region', { name: 'Day plan' }).getByRole('group', { name: 'Stay Lisbon' })).toBeVisible()
  // Route lines are map layers in the accent colour; markers are DOM and hidden from the read.
  await expect
    .poll(() => countPixels(page, page.locator('.trip-map'), 'var(--color-accent)', { only: '.trip-map', hide: '.trip-map__marker' }), {
      timeout: 30_000,
    })
    .toBeGreaterThan(50)
})

test.describe('Cities view', () => {
  test('starts folded, unfolds a city in place, folds the other and remembers Day by day across a reload', async ({ page, api }) => {
    backend(api)
    await blockTiles(page)
    await page.clock.setFixedTime('2027-06-01T08:00:00Z')
    await page.goto(`/trips/${TRIP_ID}`)
    const sheet = page.getByRole('region', { name: 'Day plan' })
    const lisbon = sheet.getByRole('button', { name: /^Lisbon/ })
    const porto = sheet.getByRole('button', { name: /^Porto/ })
    await expect(lisbon).toHaveAttribute('aria-expanded', 'false')
    await expect(porto).toHaveAttribute('aria-expanded', 'false')
    await expect(sheet.getByRole('button', { name: 'Day 1', exact: true })).toHaveCount(0)
    await expect(sheet.getByRole('group', { name: 'Transfer from Lisbon to Porto' })).toBeVisible()

    await lisbon.click()
    await expect(sheet.getByRole('button', { name: 'Day 1', exact: true })).toBeVisible()
    await porto.click()
    await expect(sheet.getByRole('button', { name: 'Day 3', exact: true })).toBeVisible()
    await expect(sheet.getByRole('button', { name: 'Day 1', exact: true })).toHaveCount(0)
    await expect(lisbon).toHaveAttribute('aria-expanded', 'false')

    await sheet.getByRole('button', { name: 'Day by day' }).click()
    await expect(sheet.getByRole('button', { name: 'Day 1', exact: true })).toBeVisible()
    await expect(sheet.getByRole('button', { name: 'Day 3', exact: true })).toBeVisible()
    await page.reload()
    await expect(sheet.getByRole('button', { name: 'Day by day' })).toHaveAttribute('aria-pressed', 'true')
    await expect(sheet.getByRole('button', { name: 'Day 1', exact: true })).toBeVisible()
  })

  test('opening a day from a link unfolds its city and folding the city closes the day', async ({ page, api }) => {
    backend(api)
    await blockTiles(page)
    await page.clock.setFixedTime('2027-06-01T08:00:00Z')
    await page.goto(`/trips/${TRIP_ID}?day=d3`)
    const sheet = page.getByRole('region', { name: 'Day plan' })
    await expect(sheet.getByRole('button', { name: 'Day 3', exact: true })).toHaveAttribute('aria-expanded', 'true')
    await expect(sheet.getByRole('button', { name: /^Porto/ })).toHaveAttribute('aria-expanded', 'true')
    await expect(sheet.getByRole('button', { name: /^Lisbon/ })).toHaveAttribute('aria-expanded', 'false')
    await sheet.getByRole('button', { name: /^Porto/ }).click()
    await expect(sheet.getByRole('button', { name: 'Day 3', exact: true })).toHaveCount(0)
    await expect(sheet.getByRole('list', { name: 'Timeline of Day 3' })).toHaveCount(0)
  })

  test.describe('opened day row at the top edge', () => {
    test.use({ reducedMotion: 'reduce' })

    async function expectAtTop(row: ReturnType<Page['locator']>) {
      await expect(async () => {
        const { offset, scroller } = await rowOffsetInScroller(row)
        expect(Math.abs(offset), `row offset in ${scroller}`).toBeLessThanOrEqual(1)
      }).toPass({ timeout: 3000 })
    }

    test('after unfolding a city and tapping a day', async ({ page, api }) => {
      backend(api)
      await blockTiles(page)
      await page.goto(`/trips/${TRIP_ID}`)
      const sheet = page.getByRole('region', { name: 'Day plan' })
      await sheet.getByRole('button', { name: /^Lisbon/ }).click()
      await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
      await expect(sheet.getByRole('list', { name: 'Timeline of Day 1' })).toBeVisible()
      await expectAtTop(sheet.locator('.day-row[data-open]'))
    })

    test('when a link opens a day of a folded city', async ({ page, api }) => {
      backend(api)
      await blockTiles(page)
      await page.goto(`/trips/${TRIP_ID}?day=d2`)
      const sheet = page.getByRole('region', { name: 'Day plan' })
      await expect(sheet.getByRole('list', { name: 'Timeline of Day 2' })).toBeVisible()
      await expectAtTop(sheet.locator('.day-row[data-open]'))
    })
  })

  test('a viewer can fold and unfold a city without edit controls', async ({ page, api }) => {
    backend(api, 'viewer')
    await blockTiles(page)
    await page.clock.setFixedTime('2027-06-01T08:00:00Z')
    await page.goto(`/trips/${TRIP_ID}`)
    const sheet = page.getByRole('region', { name: 'Day plan' })
    await expect(sheet.getByRole('button', { name: /^Lisbon/ })).toContainText('Lisbon')
    await sheet.getByRole('button', { name: /^Lisbon/ }).click()
    await expect(sheet.getByRole('button', { name: 'Day 1', exact: true })).toBeVisible()
    await expect(sheet.getByRole('button', { name: /More nights|Fewer nights|Add hotel/ })).toHaveCount(0)
  })
})

test.describe('readiness line', () => {
  const result = (id: string, name: string) => ({
    id, name, longitude: -9.14, latitude: 38.72, address: `${name}, Lisbon`, country_code: 'PT', timezone: 'Europe/Lisbon',
    category: 'hotel', source: 'photon', source_id: id,
  })

  test('the open nights open the lodging picker and saving a hotel updates the counts', async ({ page, api }) => {
    const server = backend(api) // d1 has a lodging; d2 (Lisbon) and the Lisbon to Porto transfer are open
    api.mock('GET', '/api/places/accommodation', { body: [result('p-alfama', 'Hotel Alfama')] })
    await blockTiles(page)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.clock.setFixedTime('2027-06-01T08:00:00Z')
    await page.goto(`/trips/${TRIP_ID}`)
    const sheet = page.getByRole('region', { name: 'Day plan' })
    await expect(sheet.getByText('33% planned')).toBeVisible()
    await expect(sheet.getByRole('button', { name: '1 night without a bed' })).toBeVisible()
    await expect(sheet.getByRole('button', { name: '1 transfer open' })).toBeVisible()

    await sheet.getByRole('button', { name: '1 night without a bed' }).click()
    const dialog = page.getByRole('dialog', { name: 'Place to sleep' })
    await dialog.getByRole('searchbox', { name: 'Search by name' }).fill('Alf')
    await dialog.getByRole('button', { name: /Hotel Alfama/ }).click()
    // The open night is preselected: the readiness line passes the first night without a bed.
    await expect(dialog.getByRole('combobox', { name: 'First night' })).toHaveValue('d2')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(dialog).toBeHidden()
    await expect.poll(() => server.days.find((d) => d.id === 'd2')?.lodging_id).toBeTruthy()
    // The covered night leaves the line and the percentage rises (2 of 3).
    await expect(sheet.getByText('67% planned')).toBeVisible()
    await expect(sheet.getByRole('button', { name: /night without a bed|nights without a bed/ })).toHaveCount(0)
    await expect(sheet.getByRole('button', { name: '1 transfer open' })).toBeVisible()
  })

  test('the open transfer opens Add transport between the two stays and a saved booking closes it', async ({ page, api }) => {
    const server = backend(api)
    await blockTiles(page)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.clock.setFixedTime('2027-06-01T08:00:00Z')
    await page.goto(`/trips/${TRIP_ID}`)
    const sheet = page.getByRole('region', { name: 'Day plan' })
    await sheet.getByRole('button', { name: '1 transfer open' }).click()
    const dialog = page.getByRole('dialog', { name: 'Add transport' })
    await expect(dialog.getByRole('group', { name: 'From' })).toContainText('Lisbon')
    await expect(dialog.getByRole('group', { name: 'To' })).toContainText('Porto')
    await expect(dialog.getByLabel('Departure date')).toHaveValue('2027-07-13')
    await dialog.getByLabel('Type').selectOption('train')
    await dialog.getByLabel('Train number').fill('IC 521')
    await dialog.getByLabel('Departure time').fill('09:00')
    await dialog.getByLabel('Arrival date').fill('2027-07-13')
    await dialog.getByLabel('Arrival time').fill('12:00')
    await dialog.getByRole('button', { name: 'Add transport' }).click()
    await expect(dialog).toBeHidden()
    await expect.poll(() => server.bookings.length).toBe(1)
    await expect(sheet.getByRole('button', { name: '1 transfer open' })).toHaveCount(0)
  })

  test('a viewer sees the counts as plain text', async ({ page, api }) => {
    backend(api, 'viewer')
    await blockTiles(page)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.clock.setFixedTime('2027-06-01T08:00:00Z')
    await page.goto(`/trips/${TRIP_ID}`)
    const sheet = page.getByRole('region', { name: 'Day plan' })
    await expect(sheet.getByText('1 night without a bed')).toBeVisible()
    await expect(sheet.getByRole('button', { name: '1 night without a bed' })).toHaveCount(0)
    await expect(sheet.getByRole('button', { name: '1 transfer open' })).toHaveCount(0)
  })
})

test('a planned trip without stays: Set up your route adds a stay and its days appear', async ({ page, api }) => {
  api.signedIn()
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addDay('d2', TRIP_ID, 1)
  server.addDay('d3', TRIP_ID, 2)
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [] })
  api.mock('GET', '/api/places/search', {
    body: [{ id: 'p-lis', name: 'Lisbon', longitude: -9.14, latitude: 38.72, address: 'Lisbon, Portugal', country_code: 'PT', timezone: 'Europe/Lisbon', category: 'city' }],
  })
  await blockTiles(page)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.clock.setFixedTime('2027-06-01T08:00:00Z')
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await expect(sheet.getByRole('group', { name: 'Stay Lisbon' })).toHaveCount(0)
  await sheet.getByRole('button', { name: 'Set up your route' }).click()
  const quick = page.getByRole('dialog', { name: 'Quick setup' })
  await quick.getByRole('searchbox', { name: 'Search a place to stay' }).fill('Lis')
  await quick.getByLabel('Nights', { exact: true }).fill('3')
  await quick.getByRole('button', { name: /Lisbon/ }).click()
  await expect(quick.getByRole('group', { name: 'Nights in Lisbon' })).toContainText('3')
  await quick.getByRole('button', { name: 'Done' }).click()
  await expect(quick).toBeHidden()

  // The stay fills the existing days (no new ones) and the readiness line replaces the setup prompt.
  await expect(sheet.getByRole('group', { name: 'Stay Lisbon' })).toBeVisible()
  await expect(sheet.getByRole('button', { name: 'Set up your route' })).toHaveCount(0)
  await expect(sheet.getByText(/% planned/)).toBeVisible()
  await expect.poll(() => server.stays.filter((s) => !s.deleted_at).map((s) => s.nights)).toEqual([3])
  await expect.poll(() => server.days.filter((d) => !d.deleted_at && d.stay_id).length).toBe(3)
  await expect(server.days.filter((d) => !d.deleted_at)).toHaveLength(3)
  await sheet.getByRole('button', { name: 'Day by day' }).click()
  for (const n of [1, 2, 3]) await expect(sheet.getByRole('button', { name: `Day ${n}`, exact: true })).toBeVisible()
})

test('deleting a day after the confirm updates the list, the stay nights and the readiness line', async ({ page, api }) => {
  const server = backend(api)
  await page.route(`**/api/trips/${TRIP_ID}/days/*/photos`, (route) => route.fulfill({ json: [] }))
  await page.route(`**/api/trips/${TRIP_ID}/track-days`, (route) => route.fulfill({ json: { day_ids: [] } }))
  await blockTiles(page)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await setPlanView(page, TRIP_ID, 'days')
  await page.clock.setFixedTime('2027-06-01T08:00:00Z')
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await expect(sheet.getByText('33% planned')).toBeVisible()
  await sheet.getByRole('button', { name: 'Day 2', exact: true }).click()
  await sheet.getByRole('button', { name: 'More for this day' }).click()
  await sheet.getByRole('button', { name: 'Delete day' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click()
  await expect.poll(() => server.days.filter((d) => !d.deleted_at).length).toBe(2)
  // Day 3 (Porto) moves up to Day 2, Lisbon is down to one night and its only night has a bed.
  const lisbon = sheet.getByRole('group', { name: 'Stay Lisbon' })
  await expect(lisbon.getByText('1 night', { exact: true })).toBeVisible()
  await expect(sheet.getByRole('group', { name: 'Stay Porto' }).getByRole('button', { name: 'Day 2', exact: true })).toBeVisible()
  await expect(sheet.getByRole('button', { name: /night without a bed|nights without a bed/ })).toHaveCount(0)
  await expect(sheet.getByText('50% planned')).toBeVisible()
})
