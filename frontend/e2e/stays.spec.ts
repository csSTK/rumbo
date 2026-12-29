import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'
import { setPlanView } from './fixtures/planView'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID,
  title: 'Portugal',
  start_date: '2026-12-01',
  end_date: '2026-12-03',
  travel_style: 'city_trip',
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

/** Photos and tracks are online only; the delete confirms ask for them before a day goes. */
async function serveNoMedia(page: Page, tripId: string) {
  await page.route(`**/api/trips/${tripId}/days/*/photos`, (route) => route.fulfill({ json: [] }))
  await page.route(`**/api/trips/${tripId}/track-days`, (route) => route.fulfill({ json: { day_ids: [] } }))
}

test('a two-stay trip: change the nights and the days shift', async ({ page, api }) => {
  // A failed local-store write (e.g. PrematureCommitError) only logs, so the spec must check for it.
  const consoleErrors: string[] = []
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text())
  })
  page.on('pageerror', (error) => consoleErrors.push(error.message))
  await page.clock.setFixedTime(NOW) // before the trip, so the Plan view is not replaced by Today
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addPlace('p-lisbon', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-porto', 'Porto', -8.61, 41.15)
  server.addStay('A', TRIP_ID, 0, 'p-lisbon', 2)
  server.addStay('B', TRIP_ID, 1, 'p-porto', 1)
  server.addDay('d1', TRIP_ID, 0, 'A')
  server.addDay('d2', TRIP_ID, 1, 'A')
  server.addDay('d3', TRIP_ID, 2, 'B')
  serveSync(api, server)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
  await serveNoMedia(page, TRIP_ID)

  await setPlanView(page, TRIP_ID, 'days')
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  const lisbon = sheet.getByRole('group', { name: 'Stay Lisbon' })
  const porto = sheet.getByRole('group', { name: 'Stay Porto' })
  await expect(lisbon.getByText('2 nights')).toBeVisible()
  await expect(porto.getByRole('button', { name: 'Day 3', exact: true })).toBeVisible()

  // One more night in Lisbon: Porto's day moves from day 3 to day 4.
  await lisbon.getByRole('button', { name: 'More nights in Lisbon' }).click()
  await expect(lisbon.getByText('3 nights')).toBeVisible()
  await expect(lisbon.getByRole('button', { name: 'Day 3', exact: true })).toBeVisible()
  await expect(porto.getByRole('button', { name: 'Day 4', exact: true })).toBeVisible()
  await expect(porto.getByText('Dec 4, 2026')).toBeVisible()
  await expect.poll(() => server.stays.find((s) => s.id === 'A')?.nights).toBe(3)
  await expect.poll(() => server.days.filter((d) => !d.deleted_at).length).toBe(4)

  // One night fewer again: the added last day goes away and Porto is back on day 3.
  await lisbon.getByRole('button', { name: 'Fewer nights in Lisbon' }).click()
  await expect(lisbon.getByText('2 nights')).toBeVisible()
  await expect(porto.getByRole('button', { name: 'Day 3', exact: true })).toBeVisible()
  await expect.poll(() => server.days.filter((d) => !d.deleted_at).length).toBe(3)

  // Reorder: Porto first.
  await porto.getByRole('button', { name: 'Move Porto up' }).click()
  await expect(sheet.getByRole('group', { name: /^Stay / }).first()).toHaveAccessibleName('Stay Porto')
  await expect.poll(() => server.liveStays(TRIP_ID).map((s) => s.id)).toEqual(['B', 'A'])

  expect(consoleErrors.filter((text) => /local store|PrematureCommit|Transaction/i.test(text))).toEqual([])
})

test('fewer nights asks before a day with only a journal note or uncheckable photos goes', async ({ page, api }) => {
  await page.clock.setFixedTime(NOW)
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addPlace('p-lisbon', 'Lisbon', -9.14, 38.72)
  server.addStay('A', TRIP_ID, 0, 'p-lisbon', 3)
  server.addDay('d1', TRIP_ID, 0, 'A')
  server.addDay('d2', TRIP_ID, 1, 'A')
  server.addDay('d3', TRIP_ID, 2, 'A')
  server.journal_entries.push({ id: 'j1', version: 1, day_id: 'd3', author_user_id: 'u2', text: 'Sunset', deleted_at: null })
  serveSync(api, server)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
  await serveNoMedia(page, TRIP_ID)

  await setPlanView(page, TRIP_ID, 'days')
  await page.goto(`/trips/${TRIP_ID}`)
  const lisbon = page.getByRole('region', { name: 'Day plan' }).getByRole('group', { name: 'Stay Lisbon' })
  const fewer = lisbon.getByRole('button', { name: 'Fewer nights in Lisbon' })
  const dialog = page.getByRole('alertdialog')

  await fewer.click()
  await expect(dialog).toContainText('Deleting the day also removes 1 journal note.')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(lisbon.getByText('3 nights')).toBeVisible()
  await fewer.click()
  await dialog.getByRole('button', { name: 'Remove night' }).click()
  await expect(lisbon.getByText('2 nights')).toBeVisible()

  // The photo list fails: the day has no other content, yet it is not removed without asking.
  await page.route(`**/api/trips/${TRIP_ID}/days/*/photos`, (route) => route.fulfill({ status: 500, json: {} }))
  await fewer.click()
  await expect(dialog).toContainText('They can’t be checked right now.')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(lisbon.getByText('2 nights')).toBeVisible()
})

test('fewer nights can keep the day without a stay, with its stops', async ({ page, api }) => {
  await page.clock.setFixedTime(NOW)
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addPlace('p-lisbon', 'Lisbon', -9.14, 38.72)
  server.addStay('A', TRIP_ID, 0, 'p-lisbon', 3)
  server.addDay('d1', TRIP_ID, 0, 'A')
  server.addDay('d2', TRIP_ID, 1, 'A')
  server.addDay('d3', TRIP_ID, 2, 'A')
  server.journal_entries.push({ id: 'j1', version: 1, day_id: 'd3', author_user_id: 'u2', text: 'Sunset', deleted_at: null })
  serveSync(api, server)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
  await serveNoMedia(page, TRIP_ID)

  await setPlanView(page, TRIP_ID, 'days')
  await page.goto(`/trips/${TRIP_ID}`)
  const lisbon = page.getByRole('region', { name: 'Day plan' }).getByRole('group', { name: 'Stay Lisbon' })
  await lisbon.getByRole('button', { name: 'Fewer nights in Lisbon' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Keep the day without a stay' }).click()
  await expect(lisbon.getByText('2 nights')).toBeVisible()
  await expect.poll(() => server.days.find((d) => d.id === 'd3')?.stay_id).toBeNull()
  expect(server.days.filter((d) => !d.deleted_at)).toHaveLength(3)
  await expect.poll(() => server.stays.find((s) => s.id === 'A')?.nights).toBe(2)
})

test('a planned trip without stays: the route hint opens Quick setup and a city fills the days', async ({ page, api }) => {
  api.signedIn()
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addPlace('p-s1', 'Sintra Palace', -9.39, 38.79)
  server.addDay('d1', TRIP_ID, 0)
  server.addDay('d2', TRIP_ID, 1)
  server.addStop('s1', 'd1', 0, 'p-s1')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', '/api/places/search', {
    body: [{ id: 'p-lisbon', name: 'Lisbon', longitude: -9.14, latitude: 38.72, address: null, country_code: 'PT', timezone: 'Europe/Lisbon', category: 'city' }],
  })
  await blockTiles(page)
  await serveNoMedia(page, TRIP_ID)

  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  const hint = sheet.getByRole('region', { name: 'See your plan by city' })
  await hint.getByRole('button', { name: 'Add cities and nights' }).click()
  const setup = page.getByRole('dialog', { name: 'Quick setup' })
  await expect(setup).toBeVisible()
  expect(server.pushes).toHaveLength(0)

  await setup.getByRole('searchbox').fill('Lisbon')
  await setup.getByRole('spinbutton').fill('2')
  await setup.getByRole('button', { name: /Lisbon/ }).click()
  await setup.getByRole('button', { name: 'Done' }).click()

  await expect(hint).toHaveCount(0)
  await expect(sheet.getByRole('group', { name: 'Stay Lisbon' })).toBeVisible()
  // The days that existed were taken over, not added next to new ones.
  await expect
    .poll(() => server.pushes.flat().filter((c) => c.table === 'days').map((c) => c.id).sort())
    .toEqual(['d1', 'd2'])
})

test('deleting a stay with its days leaves no sync conflict', async ({ page, api }) => {
  await page.clock.setFixedTime(NOW)
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addPlace('p-lisbon', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-porto', 'Porto', -8.61, 41.15)
  server.addStay('A', TRIP_ID, 0, 'p-lisbon', 2)
  server.addStay('B', TRIP_ID, 1, 'p-porto', 1)
  server.addDay('d1', TRIP_ID, 0, 'A')
  server.addDay('d2', TRIP_ID, 1, 'A')
  server.addDay('d3', TRIP_ID, 2, 'B')
  serveSync(api, server)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
  await serveNoMedia(page, TRIP_ID)

  await setPlanView(page, TRIP_ID, 'days')
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Delete stay Lisbon' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete days too' }).click()

  await expect.poll(() => server.days.filter((d) => !d.deleted_at).map((d) => d.id)).toEqual(['d3'])
  expect(server.stays.filter((s) => !s.deleted_at).map((s) => s.id)).toEqual(['B'])
  await expect(sheet.getByRole('group', { name: 'Stay Lisbon' })).toHaveCount(0)
  await expect(page.getByText(/clash with newer versions/)).toHaveCount(0)
})
