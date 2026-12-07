import { expect, test } from './fixtures/api'
import { pinClock } from './fixtures/clock'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

// Before the trips (2026-11-10..12), so the trip pages show the plan and not Today.
test.beforeEach(async ({ page }) => {
  await pinClock(page, NOW)
})

const trip = {
  id: TRIP_ID,
  title: 'Portugal',
  start_date: '2026-11-10',
  end_date: '2026-11-12',
  travel_style: 'road_trip',
  vehicle_profile: 'car',
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
  version: 1,
  created_at: NOW,
  updated_at: NOW,
}

// 1x1 transparent PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

function backend(api: Parameters<typeof serveSync>[0], role = 'owner') {
  const server = new FakeSyncServer({ trip, role })
  server.addDay('d1', TRIP_ID, 0)
  server.addDay('d2', TRIP_ID, 1)
  server.addPlace('p1', 'Lisbon', -9.14, 38.72)
  server.addStop('s1', 'd1', 0, 'p1')
  server.addBooking('b-train', TRIP_ID, {
    type: 'train',
    provider: 'CP Comboios',
    confirmation_code: 'XYZ789',
    starts_at: new Date(2026, 10, 11, 9, 30).toISOString(),
    details: { seat: '12A' },
  })
  server.addBooking('b-kayak', TRIP_ID, { type: 'activity', provider: 'Kayak tour' })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, {
    body: [
      { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' },
      { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' },
    ],
  })
  serveSync(api, server)
  return server
}

test('lists bookings by day, creates and edits one', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)

  await page.goto(`/trips/${TRIP_ID}/bookings`)
  await expect(page.getByRole('heading', { name: 'Bookings' })).toBeVisible()
  await expect(page.getByRole('region', { name: /^Day 2/ }).getByText('CP Comboios')).toBeVisible()
  await expect(page.getByRole('region', { name: 'Undated' }).getByText('Kayak tour')).toBeVisible()

  await page.getByRole('link', { name: 'Add booking' }).click()
  await page.getByLabel('Type').selectOption('flight')
  await page.getByLabel('Flight number').fill('TP123')
  await page.getByLabel('Provider').fill('TAP')
  await page.getByLabel('Starts').fill('2026-11-10T07:15')
  await page.getByLabel('Linked stop').selectOption('s1')
  await page.getByRole('button', { name: 'Save booking' }).click()

  const day1 = page.getByRole('region', { name: /^Day 1/ })
  await expect(day1.getByText('TAP', { exact: true })).toBeVisible()
  await expect.poll(() => server.bookings.find((b) => b.provider === 'TAP')?.details).toEqual({ flight_number: 'TP123' })
  expect(server.bookings.find((b) => b.provider === 'TAP')?.stop_id).toBe('s1')

  await day1.getByText('TAP', { exact: true }).click()
  await page.getByRole('button', { name: 'Edit' }).click()
  await page.getByLabel('Provider').fill('TAP Air Portugal')
  await page.getByLabel('Seat').fill('3C')
  await page.getByRole('button', { name: 'Save booking' }).click()
  await expect(page.getByRole('heading', { name: 'TAP Air Portugal' })).toBeVisible()
  await expect.poll(() => server.bookings.find((b) => b.provider === 'TAP Air Portugal')?.details).toEqual({
    flight_number: 'TP123',
    seat: '3C',
  })
})

test('picks a hotel for an accommodation booking, which then offers Use as lodging', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)
  api.mock('GET', '/api/places/accommodation', {
    body: [
      { id: 'p-alfama', name: 'Hotel Alfama', longitude: -9.13, latitude: 38.71, address: 'Rua 1, Lisbon', country_code: 'PT', timezone: null, category: 'hotel', kind: 'hotel' },
    ],
  })

  await page.goto(`/trips/${TRIP_ID}/bookings/new`)
  await page.getByLabel('Linked stop').selectOption('s1')
  await page.getByLabel('Place', { exact: true }).fill('Alfama')
  await page.getByRole('button', { name: /Hotel Alfama/ }).click()
  await page.getByLabel('Starts').fill('2026-11-10T15:00')
  await page.getByLabel('Ends').fill('2026-11-12T10:00')
  await page.getByRole('button', { name: 'Save booking' }).click()

  await expect.poll(() => server.bookings.find((b) => b.type === 'accommodation')?.start_place_id).toBe('p-alfama')
  await page.getByRole('region', { name: /^Day 1/ }).getByText('Accommodation').first().click()
  await expect(page.getByRole('button', { name: 'Use as lodging' })).toBeVisible()
})

test('creates a train booking with From and To and titles it with the route', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)
  api.mock('GET', '/api/places/search', {
    body: [{ id: 'p-lis', name: 'Lisboa', longitude: -9.14, latitude: 38.72, address: null, country_code: 'PT', timezone: 'Europe/Lisbon', category: 'city' }],
  })

  await page.goto(`/trips/${TRIP_ID}/bookings/new`)
  await page.getByLabel('Type').selectOption('train')
  await page.getByLabel('Train number').fill('IC 521')
  await page.getByLabel('From', { exact: true }).fill('Lisboa')
  await page.getByRole('button', { name: /Lisboa/ }).click()
  await page.getByLabel('To', { exact: true }).fill('Lisboa')
  await page.getByRole('button', { name: /Lisboa/ }).click()
  await page.getByLabel('Starts').fill('2026-11-11T09:00')
  await page.getByLabel('Ends').fill('2026-11-11T12:00')
  await page.getByRole('button', { name: 'Save booking' }).click()

  await expect.poll(() => server.bookings.find((b) => b.type === 'train' && b.start_place_id === 'p-lis')?.end_place_id).toBe('p-lis')
  await expect(page.getByText('IC 521 · Lisboa → Lisboa')).toBeVisible()
})

test('picks travellers and filters the list to Mine, remembered per trip', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)
  server.addBooking('b-bo', TRIP_ID, { type: 'activity', provider: 'Bo Surf', traveller_ids: ['u2'] })

  await page.goto(`/trips/${TRIP_ID}/bookings`)
  await expect(page.getByText('Bo Surf')).toBeVisible()
  await page.getByRole('button', { name: 'Mine' }).click()
  await expect(page.getByText('Bo Surf')).toBeHidden()
  await expect(page.getByText('Kayak tour')).toBeVisible()
  await page.reload()
  await expect(page.getByRole('button', { name: 'Mine' })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByText('Bo Surf')).toBeHidden()

  await page.getByRole('link', { name: 'Add booking' }).click()
  await page.getByLabel('Provider').fill('Ada Tour')
  await page.getByRole('group', { name: 'Who is it for?' }).getByRole('checkbox', { name: 'You' }).check()
  await page.getByRole('button', { name: 'Save booking' }).click()
  await expect.poll(() => server.bookings.find((b) => b.provider === 'Ada Tour')?.traveller_ids).toEqual(['u1'])
})

test('uploads a ticket and views it as an image', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)
  let attached = false
  await page.route('**/api/trips/*/bookings/b-kayak/attachment', async (route) => {
    const method = route.request().method()
    if (method === 'POST') {
      attached = true
      const row = server.bookings.find((b) => b.id === 'b-kayak')!
      row.has_attachment = true
      row.version += 1
      await route.fulfill({ json: row })
    } else {
      await route.fulfill({ contentType: 'image/png', body: PNG })
    }
  })

  await page.goto(`/trips/${TRIP_ID}/bookings/b-kayak`)
  await expect(page.getByText('No ticket attached.')).toBeVisible()
  await page.getByLabel('Ticket file').setInputFiles({ name: 'qr.png', mimeType: 'image/png', buffer: PNG })
  await expect(page.getByRole('img', { name: 'Ticket' })).toBeVisible()
  expect(attached).toBe(true)
  await expect(page.getByRole('button', { name: 'Remove ticket' })).toBeVisible()
})

test('a viewer sees bookings without edit controls', async ({ page, api }) => {
  api.signedIn()
  backend(api, 'viewer')
  await page.goto(`/trips/${TRIP_ID}/bookings`)
  await expect(page.getByText('CP Comboios')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Add booking' })).toHaveCount(0)
  await page.getByText('CP Comboios').click()
  await expect(page.getByRole('heading', { name: 'CP Comboios' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Edit' })).toHaveCount(0)
})

test('shows the live train status on the booking card, with the platform change', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)
  server.bookings.find((b) => b.id === 'b-train')!.details = { platform: '5' }
  server.addTransportStatus('ts1', 'b-train', TRIP_ID, { status: 'delayed', delay_minutes: 12, departure_platform: '7' })

  await page.goto(`/trips/${TRIP_ID}/bookings`)
  const status = page.getByRole('group', { name: 'Live status' })
  await expect(status).toHaveCount(1) // the kayak tour has none
  await expect(status).toContainText('+12 min')
  await expect(status).toContainText('Platform 7 (changed)')
  await expect(status).toContainText('Updated')
})

test.describe('desktop panel', () => {
  test.use({ viewport: { width: 1280, height: 800 } })

  test('shows bookings, new booking and detail in the side panel with the right back links', async ({ page, api }) => {
    api.signedIn()
    backend(api)
    await page.goto(`/trips/${TRIP_ID}/bookings`)
    const panel = page.locator('.trip-shell__panel')
    await expect(panel.getByRole('heading', { name: 'Bookings' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Back to trip' })).toHaveCount(0)
    expect(await panel.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(false)

    await panel.getByRole('link', { name: 'Add booking' }).click()
    await expect(panel.getByRole('link', { name: 'All bookings' })).toBeVisible()
    expect(await panel.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(false)

    await panel.getByRole('link', { name: 'All bookings' }).click()
    await panel.getByRole('link', { name: /CP Comboios/ }).click()
    await expect(panel.getByRole('link', { name: 'All bookings' })).toBeVisible()
    expect(await panel.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(false)
  })
})
