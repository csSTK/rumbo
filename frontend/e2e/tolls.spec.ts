import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'

const trip = {
  id: TRIP_ID,
  title: 'Alps',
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

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 } })
      : route.fulfill({ status: 200, body: '' }),
  )
}

test('the trip view lists toll countries with type, days and link; the day shows a badge', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p1', 'Munich', 11.58, 48.14)
  server.addPlace('p2', 'Salzburg', 13.05, 47.8)
  server.addStop('s1', 'd1', 0, 'p1')
  server.addStop('s2', 'd1', 1, 'p2')
  server.legs[0].toll_countries = ['AT', 'MD']
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', '/api/tolls', {
    body: [
      { country_code: 'AT', toll_type: 'vignette', info_url: 'https://example.test/at', foreign_only: false },
      { country_code: 'MD', toll_type: 'vignette', info_url: 'https://example.test/md', foreign_only: true },
    ],
  })

  await page.goto(`/trips/${TRIP_ID}`)
  const card = page.getByRole('region', { name: 'Tolls and vignettes' })
  const austria = card.getByRole('listitem', { name: 'Austria' })
  await expect(austria.getByText('Vignette required')).toBeVisible()
  await expect(austria.getByText('Day 1')).toBeVisible()
  await expect(austria.getByRole('link', { name: 'Toll info for Austria' })).toHaveAttribute('href', 'https://example.test/at')
  await expect(austria.getByText('Only for foreign-registered vehicles')).toHaveCount(0)
  const moldova = card.getByRole('listitem', { name: 'Moldova' })
  await expect(moldova.getByText('Only for foreign-registered vehicles')).toBeVisible()

  await page.getByRole('button', { name: 'Day 1', exact: true }).click()
  await expect(page.getByText('Vignette: AT')).toBeVisible()
})

test('a leg with a zone snapshot and a low_emission_zone warning show the section and the day warning', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p1', 'Lyon', 4.83, 45.76)
  server.addPlace('p2', 'Paris', 2.35, 48.86)
  server.addStop('s1', 'd1', 0, 'p1')
  server.addStop('s2', 'd1', 1, 'p2')
  ;(server.legs[0] as Record<string, unknown>).low_emission_zones = [
    { osm_ref: 'relation/1', name: 'Paris ZFE', country_code: 'FR', website: null },
  ]
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, {
    body: [
      {
        severity: 'warning',
        day_id: 'd1',
        stop_id: null,
        code: 'low_emission_zone',
        message: 'Your drive crosses a low-emission zone (Paris ZFE); check the entry rules for your vehicle.',
        params: { day: 1, zones: [{ name: 'Paris ZFE', country_code: 'FR' }], countries: ['FR'] },
      },
    ],
  })
  api.mock('GET', '/api/tolls', { body: [] })
  api.mock('GET', '/api/low-emission-zones/stickers', {
    body: [{ country_code: 'FR', sticker: 'crit_air', requirement: 'sticker', info_url: 'https://example.test/fr', as_of: '2026-12-07' }],
  })

  await page.goto(`/trips/${TRIP_ID}`)
  const section = page.getByRole('region', { name: 'Low-emission zones' })
  const france = section.getByRole('listitem', { name: 'France' })
  await expect(france.getByText("Crit'Air", { exact: true })).toBeVisible()
  await expect(france.getByText('Paris ZFE · Day 1')).toBeVisible()
  await expect(france.getByRole('link', { name: 'Official info: low-emission zone France' })).toHaveAttribute('href', 'https://example.test/fr')

  await page.getByRole('button', { name: 'Day 1', exact: true }).click()
  await expect(page.locator('.warnings__text').filter({ hasText: /Day 1: your drive crosses a low-emission zone \(Paris ZFE\)\. In France you may need a sticker \(Crit'Air\)\./ })).toBeVisible()
})
