import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { blockTiles } from './fixtures/phone'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

const baseTrip = {
  id: TRIP_ID,
  title: 'Lisbon weekend',
  start_date: null,
  end_date: null,
  travel_style: 'city_trip',
  vehicle_profile: null as string | null,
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

async function setup(page: Page, api: Parameters<Parameters<typeof test>[2]>[0]['api']) {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip: baseTrip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-a', 'Alfama', -9.13, 38.71)
  server.addStop('s1', 'd1', 0, 'p-a')
  serveSync(api, server)
  api.mock('GET', '/api/ai-settings', {
    body: { active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid', hint: null, base_url: null, model: null }] },
  })
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [] })
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
  await page.goto(`/trips/${TRIP_ID}`)
}

const sheet = (page: Page) => page.getByRole('region', { name: 'Day plan' })
const chat = (page: Page) => page.getByRole('region', { name: 'Assistant' })

test('the back control returns to the same day and sheet height', async ({ page, api }) => {
  await setup(page, api)
  await expect(sheet(page)).toHaveAttribute('data-snap', 'half')
  await page.getByRole('button', { name: 'Day 1' }).click()
  await page.getByRole('button', { name: 'Ask the assistant' }).tap()
  await expect(chat(page)).toBeVisible()
  await expect(page.getByRole('navigation', { name: 'Trip' })).toBeHidden()
  await page.getByRole('button', { name: 'Back to plan' }).tap()
  await expect(chat(page)).toBeHidden()
  await expect(sheet(page)).toHaveAttribute('data-snap', 'half')
  await expect(page.getByRole('navigation', { name: 'Trip' })).toBeVisible()
})

test('the back control returns to the Map tab', async ({ page, api }) => {
  await setup(page, api)
  await page.getByRole('navigation', { name: 'Trip' }).getByRole('button', { name: 'Map' }).tap()
  await expect(sheet(page)).toHaveAttribute('data-snap', 'peek')
  await page.getByRole('button', { name: 'Ask the assistant' }).tap()
  await page.getByRole('button', { name: 'Back to map' }).tap()
  await expect(sheet(page)).toHaveAttribute('data-snap', 'peek')
})

test('the browser back button closes the chat and stays on the trip page', async ({ page, api }) => {
  await setup(page, api)
  await page.getByRole('button', { name: 'Ask the assistant' }).tap()
  await expect(chat(page)).toBeVisible()
  await page.goBack()
  await expect(chat(page)).toBeHidden()
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}$`))
  await expect(sheet(page)).toBeVisible()
})
