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
  id: TRIP_ID, title: 'Portugal', start_date: '2026-11-10', end_date: '2026-11-12', travel_style: 'road_trip',
  vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW,
}

const draft = {
  index: 0, type: 'train', provider: 'CP Comboios', confirmation_code: 'XYZ789', starts_at: '2026-11-11T09:30:00Z',
  ends_at: null, start_location: 'Lisbon', end_location: 'Porto', start_place_id: null, end_place_id: null,
  price_minor: 2500, currency: 'EUR', details: { seat: '12A' }, trip_id: TRIP_ID, notes: [],
  confirmed_booking_id: null, dismissed: false,
}

test('settings shows the forwarding address; the inbox confirms an edited draft into the trip', async ({ page, api }) => {
  api.signedIn()
  const server = new FakeSyncServer({ trip })
  serveSync(api, server)
  api.mock('GET', '/api/auth/me', { body: { id: 'u1', email: 'ada@example.com', display_name: '', home_currency: 'EUR', locale: 'en', theme: 'system' } })
  api.mock('GET', '/api/inbox/address', { body: { address: 'bookings+tok@rumbo.example' } })
  api.mock('GET', '/api/ai-settings', {
    body: { active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid', hint: null, base_url: null, model: null, default_model: null }] },
  })

  let confirmed = false
  let sent: { trip_id: string; booking: Record<string, unknown> } | undefined
  api.mock('GET', '/api/inbox/emails', {
    respond: () => [
      {
        id: 'e1', received_at: NOW, subject: 'Your train ticket', sender: 'noreply@cp.example', status: 'needs_review',
        error: null, raw_available: true, drafts: [{ ...draft, confirmed_booking_id: confirmed ? 'b-new' : null }],
      },
    ],
  })
  api.mock('POST', '/api/inbox/emails/e1/drafts/0/confirm', {
    respond: (request) => {
      sent = request.postDataJSON()
      confirmed = true
      server.addBooking('b-new', TRIP_ID, { ...sent!.booking, source: 'email' })
      return { ...sent!.booking, id: 'b-new', trip_id: TRIP_ID, version: 1, has_attachment: false, source: 'email' }
    },
  })

  await page.goto('/settings')
  await expect(page.getByText('bookings+tok@rumbo.example')).toBeVisible()
  await page.getByRole('link', { name: 'Review imported bookings' }).click()

  await expect(page).toHaveURL(/\/inbox$/)
  await expect(page.getByRole('heading', { name: 'Lisbon to Porto' })).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Add to trip' })).toHaveValue(TRIP_ID)
  await page.getByRole('button', { name: 'Edit Train' }).click()
  await page.getByLabel('Seat').fill('14C')
  await page.getByRole('button', { name: 'Add 1 train' }).click()

  await expect(page.getByText('1 train added to Portugal')).toBeVisible()
  expect(sent?.trip_id).toBe(TRIP_ID)
  expect(sent?.booking).toMatchObject({ provider: 'CP Comboios', confirmation_code: 'XYZ789', price_minor: 2500, details: { seat: '14C' } })

  await page.goto(`/trips/${TRIP_ID}/bookings`)
  await expect(page.getByText('CP Comboios')).toBeVisible()
})

test('the inbox disables adding while offline', async ({ page, api }) => {
  api.signedIn()
  const server = new FakeSyncServer({ trip })
  serveSync(api, server)
  api.mock('GET', '/api/auth/me', { body: { id: 'u1', email: 'ada@example.com', display_name: '', home_currency: 'EUR', locale: 'en', theme: 'system' } })
  api.mock('GET', '/api/inbox/emails', {
    respond: () => [
      { id: 'e1', received_at: NOW, subject: 'Your train ticket', sender: 'noreply@cp.example', status: 'needs_review', error: null, raw_available: true, drafts: [draft] },
    ],
  })

  await page.goto('/inbox')
  await expect(page.getByRole('button', { name: 'Add 1 train' })).toBeEnabled()
  await page.context().setOffline(true)
  await expect(page.getByText('You are offline. Reviewing imported bookings needs a connection.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Add 1 train' })).toBeDisabled()
})
