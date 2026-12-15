import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID,
  title: 'Iberia',
  start_date: '2026-12-01',
  end_date: '2026-12-04',
  travel_style: 'backpacking',
  vehicle_profile: null,
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
  version: 1,
  created_at: NOW,
  updated_at: NOW,
  role: 'owner',
}

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({
          json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 },
        })
      : route.fulfill({ status: 200, body: '' }),
  )
}

// Backpacking trip with a stay in Lisbon (PT, 2 nights) and one in A Coruña (ES, 2 nights).
async function setup(page: Page, api: Parameters<Parameters<typeof test>[2]>[0]['api']) {
  await page.clock.setFixedTime(NOW) // before the trip, so the Plan view is not replaced by Today
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addPlace('p-lisbon', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-coruna', 'A Coruña', -8.41, 43.37)
  const coruna = server.places.find((p) => p.id === 'p-coruna')
  if (coruna) Object.assign(coruna, { country_code: 'ES', timezone: 'Europe/Madrid' })
  server.addStay('A', TRIP_ID, 0, 'p-lisbon', 2)
  server.addStay('B', TRIP_ID, 1, 'p-coruna', 2)
  server.addDay('d1', TRIP_ID, 0, 'A')
  server.addDay('d2', TRIP_ID, 1, 'A')
  server.addDay('d3', TRIP_ID, 2, 'B')
  server.addDay('d4', TRIP_ID, 3, 'B')
  serveSync(api, server)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
}

test('the itinerary shows a price tier per stay and cheap-transport links on the transfer', async ({ page, api }) => {
  await setup(page, api)
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  for (const name of ['Lisbon', 'A Coruña']) {
    const stay = sheet.getByRole('group', { name: `Stay ${name}` })
    await expect(stay.getByRole('img', { name: 'Price level: 3 of 4' })).toHaveText('€€€')
  }

  const transfer = sheet.getByRole('group', { name: 'Transfer from Lisbon to A Coruña' })
  const links = transfer.getByRole('group', { name: 'Cheap transport from Lisbon to A Coruña' })
  await expect(links).toBeVisible()
  const href = (name: RegExp) => links.getByRole('link', { name }).getAttribute('href')
  // Names are percent-encoded: encodeURIComponent in the path, URLSearchParams (space as +) in the queries.
  expect(await href(/^Rome2rio/)).toBe('https://www.rome2rio.com/map/Lisbon/A%20Coru%C3%B1a')
  const omio = new URL((await href(/^Omio/)) ?? '')
  expect(omio.href).toContain('departure=Lisbon&arrival=A+Coru%C3%B1a&departure_date=2026-12-03')
  expect(omio.searchParams.get('arrival')).toBe('A Coruña')
  const flix = new URL((await href(/^FlixBus/)) ?? '')
  expect(flix.href).toContain('departureCity=Lisbon&arrivalCity=A+Coru%C3%B1a&rideDate=03.12.2026')
  expect(flix.searchParams.get('arrivalCity')).toBe('A Coruña')
  // Google Maps transit uses the stays' coordinates.
  const maps = new URL((await href(/^Google Maps/)) ?? '')
  expect(maps.hostname).toContain('google.com')
  expect(maps.searchParams.get('origin')).toBe('38.72,-9.14')
  expect(maps.searchParams.get('destination')).toBe('43.37,-8.41')
})

test('Essentials shows a card per trip country, the attribution, and works offline', async ({ page, api, context }) => {
  await setup(page, api)
  await page.goto(`/trips/${TRIP_ID}`)
  const openEssentials = async () => {
    await page.getByRole('button', { name: 'More' }).click()
    await page.getByRole('menuitem', { name: 'Essentials' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Essentials' })).toBeVisible()
  }
  await openEssentials()

  const cards = page.getByRole('article')
  await expect(cards).toHaveCount(2)
  await expect(cards.nth(0).getByRole('heading', { name: 'Portugal' })).toBeVisible()
  await expect(cards.nth(1).getByRole('heading', { name: 'Spain' })).toBeVisible()
  // Both countries use plugs C and F at 230 V with the general number 112 (bundled table); each card has its own.
  for (const i of [0, 1]) {
    const card = cards.nth(i)
    await expect(card.getByText('C, F', { exact: true })).toBeVisible()
    await expect(card.getByText('230 V', { exact: true })).toBeVisible()
    const emergency = card.getByRole('link', { name: 'Call General 112' })
    await expect(emergency).toHaveCount(1)
    await expect(emergency).toHaveAttribute('href', 'tel:112')
  }
  await expect(cards.nth(0).getByRole('link', { name: /Official travel advice/ })).toHaveAttribute(
    'href',
    /^https:\/\/www\.gov\.uk\/foreign-travel-advice\/portugal/,
  )
  await expect(cards.nth(1).getByRole('link', { name: /Official travel advice/ })).toHaveAttribute(
    'href',
    /^https:\/\/www\.gov\.uk\/foreign-travel-advice\/spain/,
  )
  await expect(page.getByText(/Price levels: World Bank.*data from 20\d\d/)).toBeVisible()
  await expect(page.getByRole('link', { name: /World Bank data source/ })).toBeVisible()

  // The page reads the local store: with the network gone, leaving and re-opening it still renders.
  await context.setOffline(true)
  await page.goBack()
  await openEssentials()
  await expect(page.getByRole('article')).toHaveCount(2)
  await expect(page.getByText(/Price levels: World Bank/)).toBeVisible()
})
