import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

test('start page shows the tagline and subline', async ({ page, api }) => {
  api.signedIn()
  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1, name: 'Find your course.' })).toBeVisible()
  await expect(
    page.getByText('Plan road trips, backpacking and city trips together, offline-ready.'),
  ).toBeVisible()
})

const baseTrip = {
  deleted_at: null,
  id: '11111111-1111-4111-8111-111111111111',
  title: 'Lofoten',
  start_date: '2099-06-01',
  end_date: '2099-06-07',
  travel_style: 'road_trip',
  vehicle_profile: 'camper',
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
  version: 1,
  created_at: '2026-11-09T10:00:00Z',
  updated_at: '2026-11-09T10:00:00Z',
  role: 'owner',
}

test('start screen leads with the next trip and lists the others under Later', async ({ page, api }) => {
  api.signedIn()
  const server = new FakeSyncServer({ trip: baseTrip, role: 'owner' })
  server.addPlace('p1', 'Svolvaer', 14.56, 68.23)
  server.addDay('d1', baseTrip.id, 0)
  server.addStop('s1', 'd1', 0, 'p1')
  server.trips.push({
    ...baseTrip,
    id: '22222222-2222-4222-8222-222222222222',
    title: 'Interrail Balkans',
    travel_style: 'backpacking',
    vehicle_profile: null,
    start_date: '2099-09-01',
    end_date: '2099-09-10',
  })
  server.memberships.push({ trip_id: '22222222-2222-4222-8222-222222222222', role: 'owner' })
  serveSync(api, server)
  await page.goto('/')
  const next = page.getByRole('region', { name: 'Next up' })
  await expect(next.getByText('Lofoten')).toBeVisible()
  await expect(next.getByText(/days to go/)).toBeVisible()
  await expect(next.getByText('1 stop')).toBeVisible()
  await expect(page.getByRole('region', { name: 'Later' }).getByText('Interrail Balkans')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Plan a new trip' })).toBeVisible()
})

test('start screen without trips shows a call to action that opens the new trip sheet', async ({ page, api }) => {
  api.signedIn()
  await page.goto('/')
  await expect(page.getByText('No trips yet')).toBeVisible()
  await page.getByRole('button', { name: 'Plan a new trip' }).click()
  await expect(page.getByRole('dialog', { name: 'Where to?' })).toBeVisible()
})
