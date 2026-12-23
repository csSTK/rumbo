import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID,
  title: 'Portugal',
  start_date: null,
  end_date: null,
  travel_style: 'road_trip',
  vehicle_profile: 'ev',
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

const charger = {
  id: 'poi-charger',
  name: 'Ionity Sintra',
  longitude: -9.25,
  latitude: 38.76,
  address: null,
  country_code: 'PT',
  timezone: 'Europe/Lisbon',
  category: 'charging',
  opening_hours: 'Mo-Su 00:00-24:00',
  details: { capacity: '8' },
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

test('search chargers along a leg and add one as a stop', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-s2', 'Sintra', -9.38, 38.8)
  server.addPlace('poi-charger', 'Ionity Sintra', -9.25, 38.76) // upserted by the real server on search
  server.addStop('s1', 'd1', 0, 'p-s1')
  server.addStop('s2', 'd1', 1, 'p-s2')
  serveSync(api, server)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
  let poiUrl = ''
  await page.route(`**/api/trips/${TRIP_ID}/pois*`, (route) => {
    poiUrl = route.request().url()
    return route.fulfill({ json: [charger] })
  })

  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await sheet.getByRole('radio', { name: 'Along a leg' }).check()
  await sheet.getByRole('combobox').selectOption({ label: 'Lisbon to Sintra' })
  await sheet.getByRole('button', { name: 'Chargers' }).click()

  await expect(page.getByRole('button', { name: 'Ionity Sintra', exact: true })).toBeVisible()
  expect(poiUrl).toContain('leg_id=leg-s1-s2')
  expect(poiUrl).toContain('category=charging')

  // The map marker opens the same detail as the list (keyboard: it may sit behind the sheet).
  await page.getByRole('button', { name: 'Ionity Sintra', exact: true }).focus()
  await page.keyboard.press('Enter')
  await expect(sheet.getByText('Mo-Su 00:00-24:00')).toBeVisible()
  await sheet.getByRole('button', { name: 'Back to results' }).click()

  await sheet.getByRole('button', { name: 'Details for Ionity Sintra' }).click()
  await expect(sheet.getByText('Mo-Su 00:00-24:00')).toBeVisible()
  await sheet.getByRole('button', { name: 'Add as stop' }).click()

  await expect(sheet.getByRole('status').filter({ hasText: /^Added .+ to Day 1\.$/ })).toHaveText('Added Ionity Sintra to Day 1.')
  await expect(sheet.getByRole('button', { name: 'Remove Ionity Sintra' })).toBeVisible()
  await expect.poll(() => server.liveStops('d1').map((s) => s.kind)).toEqual(['sight', 'sight', 'charging'])
})

test('camper trip finds overnight parking, shows its services and adds a sleep stop', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip: { ...trip, vehicle_profile: 'camper' }, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
  server.addPlace('poi-parking', 'Stellplatz Seeblick', -9.2, 38.75)
  server.addStop('s1', 'd1', 0, 'p-s1')
  serveSync(api, server)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
  let nearbyUrl = ''
  await page.route('**/api/places/nearby*', (route) => {
    nearbyUrl = route.request().url()
    return route.fulfill({
      json: [
        {
          id: 'poi-parking',
          name: 'Stellplatz Seeblick',
          longitude: -9.2,
          latitude: 38.75,
          address: null,
          country_code: 'PT',
          timezone: 'Europe/Lisbon',
          category: 'overnight_parking',
          opening_hours: null,
          details: {},
          services: {
            water: true,
            dump_grey: null,
            dump_black: null,
            power: false,
            toilets: null,
            showers: null,
            fee: false,
            max_stay: '48h',
            website: 'https://example.com/park',
          },
        },
      ],
    })
  })

  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await sheet.getByRole('button', { name: 'Overnight parking' }).click()
  await sheet.getByRole('button', { name: 'Details for Stellplatz Seeblick' }).click()

  expect(nearbyUrl).toContain('category=overnight_parking')
  await expect(sheet.getByText('Water: yes')).toBeVisible()
  await expect(sheet.getByText('Power: no')).toBeVisible()
  await expect(sheet.getByText('Free')).toBeVisible()
  await expect(sheet.getByRole('link', { name: 'Website' })).toHaveAttribute('href', 'https://example.com/park')
  await sheet.getByRole('button', { name: 'Add as stop' }).click()
  await expect.poll(() => server.liveStops('d1').map((s) => s.kind)).toEqual(['sight', 'sleep'])
  // The new stop row in the day list and the search result share the label 'Details for ...'; the stop row opens the
  // stop's detail, which has no 'Use as lodging', so scope the click to the results region.
  await expect(sheet.getByRole('status').filter({ hasText: /^Added .+ to Day 1\.$/ })).toHaveText('Added Stellplatz Seeblick to Day 1.')
  // The new stop moves the search anchor, so the results reload: both rows (stop row and refreshed search result) are
  // present only once the new results have arrived. Clicking earlier hits a result row that is about to be replaced.
  await expect(sheet.getByRole('button', { name: 'Details for Stellplatz Seeblick' })).toHaveCount(2)
  await sheet
    .getByRole('region', { name: 'Find along the way' })
    .getByRole('button', { name: 'Details for Stellplatz Seeblick' })
    .click()
  // Ready state of the details sheet: its heading and services list are shown before looking for the lodging button.
  await expect(sheet.getByRole('heading', { name: 'Stellplatz Seeblick' })).toBeVisible()
  await expect(sheet.getByText('Water: yes')).toBeVisible()
  await sheet.getByRole('button', { name: 'Use as lodging' }).click()
  await expect(sheet.getByRole('status').filter({ hasText: 'is now where you sleep on Day 1' })).toBeVisible()
})

const parking = {
  id: 'poi-parking',
  name: 'Stellplatz Seeblick',
  longitude: -9.2,
  latitude: 38.75,
  address: null,
  country_code: 'PT',
  timezone: 'Europe/Lisbon',
  category: 'overnight_parking',
  opening_hours: null,
  details: {},
  services: {},
}

test('camper trip searches dump stations along a leg and adds one as an other stop', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip: { ...trip, vehicle_profile: 'camper' }, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-s2', 'Sintra', -9.38, 38.8)
  server.addPlace('poi-dump', 'Entsorgung Sintra', -9.25, 38.76)
  server.addStop('s1', 'd1', 0, 'p-s1')
  server.addStop('s2', 'd1', 1, 'p-s2')
  serveSync(api, server)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
  let poiUrl = ''
  await page.route(`**/api/trips/${TRIP_ID}/pois*`, (route) => {
    poiUrl = route.request().url()
    return route.fulfill({
      json: [
        {
          ...charger,
          id: 'poi-dump',
          name: 'Entsorgung Sintra',
          category: 'dump_station',
          opening_hours: null,
          details: {},
          services: {},
        },
      ],
    })
  })

  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await sheet.getByRole('radio', { name: 'Along a leg' }).check()
  await sheet.getByRole('combobox').selectOption({ label: 'Lisbon to Sintra' })
  await sheet.getByRole('button', { name: 'Dump station' }).click()

  await expect.poll(() => poiUrl).toContain('category=dump_station')
  expect(poiUrl).toContain('leg_id=leg-s1-s2')
  await sheet.getByRole('button', { name: 'Details for Entsorgung Sintra' }).click()
  await sheet.getByRole('button', { name: 'Add as stop' }).click()

  await expect(sheet.getByRole('status').filter({ hasText: /^Added .+ to Day 1\.$/ })).toHaveText('Added Entsorgung Sintra to Day 1.')
  await expect.poll(() => server.liveStops('d1').map((s) => s.kind)).toEqual(['sight', 'sight', 'other'])
})

test('using overnight parking as lodging asks before replacing the existing lodging', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip: { ...trip, vehicle_profile: 'camper' }, role: 'owner' })
  server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-hotel', 'Hotel Sol', -9.15, 38.73)
  server.addPlace('poi-parking', 'Stellplatz Seeblick', -9.2, 38.75)
  server.addLodging('l1', TRIP_ID, 'p-hotel')
  server.addDay('d1', TRIP_ID, 0, null, 'l1')
  server.addStop('s1', 'd1', 0, 'p-s1')
  serveSync(api, server)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
  await page.route('**/api/places/nearby*', (route) => route.fulfill({ json: [parking] }))

  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await sheet.getByRole('button', { name: 'Overnight parking' }).click()
  await sheet.getByRole('button', { name: 'Details for Stellplatz Seeblick' }).click()
  await sheet.getByRole('button', { name: 'Use as lodging' }).click()

  const dialog = page.getByRole('alertdialog').or(page.getByRole('dialog')).filter({ hasText: 'Replace the lodging?' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByText('Day 1 already sleeps at Hotel Sol. This place replaces it.')).toBeVisible()

  // Cancel keeps the hotel.
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()
  expect(server.days[0].lodging_id).toBe('l1')

  await sheet.getByRole('button', { name: 'Use as lodging' }).click()
  await dialog.getByRole('button', { name: 'Replace lodging' }).click()
  await expect(sheet.getByRole('status').filter({ hasText: 'is now where you sleep on Day 1' })).toBeVisible()
  await expect.poll(() => server.days[0].lodging_id).not.toBe('l1')
  // The day sleeps at a new lodging that is the chosen overnight parking, not another place or an empty lodging.
  const lodgingId = server.days[0].lodging_id
  expect(lodgingId).not.toBeNull()
  const lodging = server.lodgings.find((l) => l.id === lodgingId)
  expect(lodging?.trip_id).toBe(TRIP_ID)
  expect(lodging?.place_id).toBe('poi-parking')
  expect(server.places.find((p) => p.id === lodging?.place_id)?.name).toBe('Stellplatz Seeblick')
})

test('car trip keeps the old chips without camper ones', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip: { ...trip, vehicle_profile: 'car' }, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
  server.addStop('s1', 'd1', 0, 'p-s1')
  serveSync(api, server)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))

  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await expect(sheet.getByRole('button', { name: 'Campsites' })).toBeVisible()
  await expect(sheet.getByRole('button', { name: 'Fuel' })).toBeVisible()
  await expect(sheet.getByRole('button', { name: 'Chargers' })).toBeVisible()
  await expect(sheet.getByRole('button', { name: 'Overnight parking' })).toHaveCount(0)
  await expect(sheet.getByRole('button', { name: 'Dump station' })).toHaveCount(0)
})
