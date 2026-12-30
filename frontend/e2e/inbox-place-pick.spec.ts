import { expect, test } from './fixtures/api'
import { pinClock } from './fixtures/clock'
import { draft, inboxFile, NOW, TRIP_ID } from './fixtures/inbox'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

// Before the trip (2027-04-02..17), so nothing opens Today.
test.beforeEach(async ({ page }) => {
  await pinClock(page, NOW)
})

const trip = {
  id: TRIP_ID, title: 'China in April', start_date: '2027-04-02', end_date: '2027-04-17', travel_style: 'backpacking',
  vehicle_profile: null, max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW,
  destination_place_id: 'p-beijing',
}
const OLD = { id: 'p-old', name: 'Jianguo Garden Hotel', timezone: 'Asia/Shanghai' }
const PICKED_ID = 'p-picked'

test('picking another hotel in the import review sends its id when the booking is added', async ({ page, api }) => {
  api.signedIn()
  const server = new FakeSyncServer({ trip })
  server.addPlace('p-beijing', 'Beijing', 116.4, 39.9)
  serveSync(api, server)
  api.mock('GET', '/api/auth/me', { body: { id: 'u1', email: 'ada@example.com', display_name: '', home_currency: 'EUR', locale: 'en', theme: 'system' } })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }] })
  const hotel = draft(0, {
    type: 'accommodation', provider: 'Jianguo Garden Hotel', confirmation_code: null, starts_at: '2027-04-03T07:00:00Z',
    ends_at: '2027-04-08T04:00:00Z', start_location: 'Beijing', start_place_id: OLD.id, start_place: OLD,
    timezone: OLD.timezone, price_minor: 41200,
  })
  const item = inboxFile('f1', [hotel], { file_name: 'hotel.pdf' })
  api.mock('GET', '/api/inbox/emails', { respond: () => (hotel.confirmed_booking_id ? [] : [item]) })
  const searches: string[] = []
  api.mock('GET', '/api/places/accommodation', {
    respond: (request) => {
      searches.push(new URL(request.url()).searchParams.get('q') ?? '')
      return [
        { id: PICKED_ID, name: 'Hutong Courtyard Inn', longitude: 116.41, latitude: 39.92, address: 'Nanluoguxiang 5', country_code: 'CN', timezone: 'Asia/Shanghai', category: 'hotel', kind: 'hotel' },
      ]
    },
  })
  let sent: { trip_id: string; booking: Record<string, unknown> } | undefined
  api.mock('POST', '/api/inbox/emails/f1/drafts/0/confirm', {
    respond: (request) => {
      sent = request.postDataJSON()
      hotel.confirmed_booking_id = 'b-0'
      server.addBooking('b-0', TRIP_ID, { ...sent!.booking, source: 'file' })
      return { ...sent!.booking, id: 'b-0', trip_id: TRIP_ID, version: 1, has_attachment: false, source: 'file' }
    },
  })

  await page.goto('/inbox')
  // The review starts with the hotel the file named.
  await expect(page.getByRole('heading', { name: 'Jianguo Garden Hotel' })).toBeVisible({ timeout: 30_000 })
  await page.getByRole('button', { name: 'Edit Jianguo Garden Hotel' }).click()
  await page.getByRole('button', { name: 'Change', exact: true }).click()
  await page.getByRole('searchbox', { name: 'Place' }).fill('Hutong')
  await page.getByRole('button', { name: /Hutong Courtyard Inn/ }).click()
  await expect(page.locator('.booking-form__place-chosen')).toContainText('Hutong Courtyard Inn')
  await page.getByRole('button', { name: 'Done' }).click()
  await page.getByRole('button', { name: 'Add hotel' }).click()

  await expect.poll(() => sent?.booking.start_place_id, { timeout: 30_000 }).toBe(PICKED_ID)
  expect(sent?.trip_id).toBe(TRIP_ID)
  expect(sent?.booking).toMatchObject({ type: 'accommodation', provider: 'Jianguo Garden Hotel' })
  expect(searches).toContain('Hutong')
})
