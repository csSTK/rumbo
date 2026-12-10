import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

// Smoke test for the German UI: the user's locale setting (GET /api/auth/me) selects the language.
// Labels are taken from src/locales/de/*.json.
const ME = { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'de', theme: 'system' }
const TRIP_ID = '22222222-2222-4222-8222-222222222222'
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID,
  title: 'Portugal',
  start_date: '2027-06-01',
  end_date: '2027-06-07',
  travel_style: 'road_trip',
  vehicle_profile: 'car',
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: 6000,
  daily_budget_currency: 'EUR',
  cover_image_url: null,
  version: 1,
  created_at: NOW,
  updated_at: NOW,
}

const TILEJSON = {
  tilejson: '3.0.0',
  tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'],
  minzoom: 0,
  maxzoom: 14,
}

test('German UI: create a trip, then the day sheet, budget and bookings', async ({ page, api }) => {
  api.signedIn()
  api.mock('GET', '/api/auth/me', { body: ME })
  // Start with no trips so the trip is created through the UI.
  const server = new FakeSyncServer({ trip })
  server.trips = []
  server.memberships = []
  serveSync(api, server)
  await page.route(/\/api\/trips\/[0-9a-f-]{36}\/feasibility$/, (route) => route.fulfill({ json: [] }))
  // The trip id is created by the app, so match the members call by pattern.
  await page.route(/\/api\/trips\/[0-9a-f-]{36}\/members$/, (route) =>
    route.fulfill({ json: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }] }),
  )
  // Keep the map offline: tile hosts answer with an empty TileJSON / empty tiles.
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: TILEJSON })
      : route.fulfill({ status: 200, body: '' }),
  )

  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1, name: 'Finde deinen Kurs.' })).toBeVisible()
  await page.getByRole('button', { name: 'Neue Reise planen' }).click()

  const dialog = page.getByRole('dialog', { name: 'Wohin?' })
  // Error path: the end date may not be before the start date.
  await dialog.getByLabel('Von', { exact: true }).fill('2027-06-07')
  await dialog.getByLabel('Bis', { exact: true }).fill('2027-06-01')
  await dialog.getByRole('button', { name: 'Reise anlegen' }).click()
  await expect(dialog.getByText('Das Enddatum darf nicht vor dem Startdatum liegen.')).toBeVisible()
  await dialog.getByLabel('Bis', { exact: true }).fill('2027-06-07')
  await dialog.getByRole('button', { name: 'Reise anlegen' }).click()

  // A new trip opens Quick setup; close it to reach the trip.
  const quick = page.getByRole('dialog', { name: 'Orte & Nächte' })
  await expect(quick).toBeVisible()
  await quick.getByRole('button', { name: 'Fertig' }).click()
  await expect(quick).toBeHidden()
  await expect(page.getByRole('heading', { level: 1, name: 'Neue Reise' })).toBeVisible()
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('region', { name: 'Tagesplan' })).toBeVisible()

  await page.locator('.trip-rail').getByRole('link', { name: 'Budget' }).click()
  await expect(page.getByRole('heading', { name: 'Budget' })).toBeVisible()
  await expect(page.getByText('Noch keine Ausgaben.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Ausgabe hinzufügen' })).toBeVisible()

  await expect(page.getByRole('link', { name: 'Zurück zur Reise' })).toHaveCount(0)
  await page.locator('.trip-rail').getByRole('link', { name: 'Buchungen' }).click()
  await expect(page.getByRole('heading', { name: 'Buchungen' })).toBeVisible()
  await expect(page.getByText('Noch keine Buchungen.')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Buchung hinzufügen' })).toBeVisible()
})
