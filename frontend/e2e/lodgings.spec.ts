import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'
import { setPlanView } from './fixtures/planView'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: '2026-12-01', end_date: '2026-12-03', travel_style: 'city_trip',
  vehicle_profile: null, max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

const result = (id: string, name: string, kind: string) => ({
  id, name, longitude: -9.13, latitude: 38.71, address: 'Rua 1, Lisbon', country_code: 'PT', timezone: null, category: kind, kind,
})

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 } })
      : route.fulfill({ status: 200, body: '' }),
  )
}

test('add a hotel for nights 1-2 and another for night 3; the no-place-to-sleep warning clears', async ({ page, api }) => {
  await page.clock.setFixedTime(NOW) // before the trip, so the Plan view is not replaced by Today
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addPlace('p-lisbon', 'Lisbon', -9.14, 38.72)
  server.addStay('A', TRIP_ID, 0, 'p-lisbon', 3)
  server.addDay('d1', TRIP_ID, 0, 'A')
  server.addDay('d2', TRIP_ID, 1, 'A')
  server.addDay('d3', TRIP_ID, 2, 'A')
  serveSync(api, server)
  // The server checks each day: one without a lodging has no place to sleep.
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, {
    respond: () =>
      server.days
        .filter((d) => !d.deleted_at && !d.lodging_id)
        .map((d) => ({ severity: 'warning', day_id: d.id, stop_id: null, code: 'no_overnight', message: `Day ${Number(String(d.id).slice(1))} has no place to sleep.` })),
  })
  api.mock('GET', '/api/places/accommodation', {
    respond: (request) =>
      new URL(request.url()).searchParams.get('q')?.startsWith('Alf')
        ? [result('p-alfama', 'Hotel Alfama', 'hotel')]
        : [result('p-sunny', 'Sunny Hostel', 'hostel')],
  })

  await setPlanView(page, TRIP_ID, 'days')
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  const stay = sheet.getByRole('group', { name: 'Stay Lisbon' })
  // Three nights without a lodging: the warnings collapse into one group with a count; its members are the single warnings.
  const group = sheet.getByRole('button', { name: '3 warnings: no place to sleep' })
  await expect(group).toBeVisible()
  await group.click()
  for (const n of [1, 2, 3]) await expect(sheet.getByRole('button', { name: new RegExp(`Day ${n} has no place to sleep`) })).toBeVisible()

  // Nights 1-2 at the first hotel.
  await stay.getByRole('button', { name: 'Add hotel' }).click()
  const dialog = page.getByRole('dialog', { name: 'Place to sleep' })
  await dialog.getByRole('searchbox', { name: 'Search by name' }).fill('Alf')
  await dialog.getByRole('button', { name: /Hotel Alfama/ }).click()
  await dialog.getByRole('combobox', { name: 'Last night' }).selectOption('d2')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(stay.getByText('Hotel Alfama')).toBeVisible()
  await expect(stay.getByText('Night 1–2')).toBeVisible()

  // Night 3 at another one: the free night is preselected.
  await stay.getByRole('button', { name: 'Add hotel' }).click()
  await dialog.getByRole('searchbox', { name: 'Search by name' }).fill('Sun')
  await dialog.getByRole('button', { name: /Sunny Hostel/ }).click()
  await expect(dialog.getByRole('combobox', { name: 'First night' })).toHaveValue('d3')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(stay.getByText('Sunny Hostel')).toBeVisible()
  await expect(stay.getByText('Night 3', { exact: true })).toBeVisible()

  await expect.poll(() => server.lodgings.filter((l) => !l.deleted_at).length).toBe(2)
  await expect.poll(() => server.days.map((d) => d.lodging_id !== null)).toEqual([true, true, true])
  // Neither the group chip nor any single warning is left.
  await expect(sheet.getByRole('button', { name: /no place to sleep/ })).toHaveCount(0)
})

test('use a hotel booking as lodging from its detail page', async ({ page, api }) => {
  await page.clock.setFixedTime(NOW) // before the trip, so the Plan view is not replaced by Today
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addPlace('p-lisbon', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-alfama', 'Hotel Alfama', -9.13, 38.71)
  server.addStay('A', TRIP_ID, 0, 'p-lisbon', 3)
  server.addDay('d1', TRIP_ID, 0, 'A')
  server.addDay('d2', TRIP_ID, 1, 'A')
  server.addDay('d3', TRIP_ID, 2, 'A')
  server.addBooking('b-hotel', TRIP_ID, {
    type: 'accommodation', provider: 'Hotel Alfama', start_place_id: 'p-alfama',
    starts_at: new Date(2026, 11, 1, 15).toISOString(), ends_at: new Date(2026, 11, 3, 10).toISOString(),
  })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [] })
  serveSync(api, server)

  await page.goto(`/trips/${TRIP_ID}/bookings/b-hotel`)
  await page.getByRole('button', { name: 'Use as lodging' }).click()
  await expect(page.getByText('2 nights set as place to sleep.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Update lodging' })).toBeVisible()
  await expect.poll(() => server.lodgings.filter((l) => !l.deleted_at).map((l) => l.booking_id)).toEqual(['b-hotel'])
  await expect.poll(() => server.days.map((d) => d.lodging_id !== null)).toEqual([true, true, false])
})

test('the hotel search shows a spinner while Overpass is slow, an error with Retry when it fails, and recovers', async ({ page, api }) => {
  test.setTimeout(90_000)
  await page.clock.setFixedTime(NOW) // before the trip, so the Plan view is not replaced by Today
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addPlace('p-lisbon', 'Lisbon', -9.14, 38.72)
  server.addStay('A', TRIP_ID, 0, 'p-lisbon', 3)
  server.addDay('d1', TRIP_ID, 0, 'A')
  server.addDay('d2', TRIP_ID, 1, 'A')
  server.addDay('d3', TRIP_ID, 2, 'A')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  // The first search hangs until released, then fails (429 is not retried by the query client); the second succeeds.
  let calls = 0
  let release: () => void = () => {}
  const slow = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/api/places/accommodation**', async (route) => {
    calls += 1
    if (calls === 1) {
      await slow
      await route.fulfill({ status: 429, json: { code: 'rate_limited', message: 'Too many requests' } })
    } else {
      await route.fulfill({ json: [result('p-alfama', 'Hotel Alfama', 'hotel')] })
    }
  })

  await setPlanView(page, TRIP_ID, 'days')
  await page.goto(`/trips/${TRIP_ID}`)
  const stay = page.getByRole('region', { name: 'Day plan' }).getByRole('group', { name: 'Stay Lisbon' })
  await stay.getByRole('button', { name: 'Add hotel' }).click()
  const dialog = page.getByRole('dialog', { name: 'Place to sleep' })
  await dialog.getByRole('searchbox', { name: 'Search by name' }).fill('Alf')

  await expect(dialog.getByRole('status').filter({ hasText: 'Loading…' })).toBeVisible()
  await expect(dialog.getByRole('alert')).toHaveCount(0)
  release()
  const error = dialog.getByRole('alert')
  await expect(error).toContainText('Too many searches. Try again in a minute.')
  await expect(dialog.getByRole('status').filter({ hasText: 'Loading…' })).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: /Hotel Alfama/ })).toHaveCount(0)

  await error.getByRole('button', { name: 'Retry' }).click()
  await expect(dialog.getByRole('button', { name: /Hotel Alfama/ })).toBeVisible()
  await expect(dialog.getByRole('alert')).toHaveCount(0)
  expect(calls).toBe(2)
})
