import { expect, test } from './fixtures/api'

const trip = {
  id: '11111111-1111-4111-8111-111111111111',
  title: 'Lofoten',
  start_date: '2027-06-01',
  end_date: '2027-06-07',
  travel_style: 'road_trip',
  vehicle_profile: 'camper',
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: 4500,
  daily_budget_currency: 'EUR',
  cover_image_url: null,
  version: 1,
  created_at: '2026-11-09T10:00:00Z',
  updated_at: '2026-11-09T10:00:00Z',
  role: 'owner',
}

test('create a trip, see it in the list and open it', async ({ page, api }) => {
  api.signedIn()
  const trips: unknown[] = []
  await page.route('**/api/trips', async (route) => {
    const request = route.request()
    if (request.method() === 'POST') {
      const body = request.postDataJSON()
      trips.push({ ...trip, ...body })
      await route.fulfill({ status: 201, json: trips[trips.length - 1] })
    } else {
      await route.fulfill({ json: trips })
    }
  })
  await page.route(/\/api\/trips\/[0-9a-f-]{36}$/, (route) =>
    route.fulfill({ json: trips[0] }),
  )

  await page.goto('/')
  await expect(page.getByText('No trips yet')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Settings' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()

  await page.getByRole('button', { name: 'New trip' }).click()
  const dialog = page.getByRole('dialog', { name: 'New trip' })
  await dialog.getByLabel('Title').fill('Lofoten')
  await dialog.getByLabel('Start date').fill('2027-06-01')
  await dialog.getByLabel('End date').fill('2027-06-07')
  await dialog.getByLabel('Daily budget').fill('45')
  await dialog.getByRole('button', { name: 'Create trip' }).click()

  const card = page.getByRole('link', { name: /Lofoten/ })
  await expect(card).toBeVisible()
  await expect(dialog).toBeHidden()
  await card.click()
  await expect(page.getByRole('heading', { level: 1, name: 'Lofoten' })).toBeVisible()
})
