import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from './fixtures/api'
import { pinClock } from './fixtures/clock'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

// Before the trips (2026-11-10..12), so the trip pages show the plan and not Today.
test.beforeEach(async ({ page }) => {
  await pinClock(page, NOW)
})
const ICS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'two-bookings.ics')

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

/** Two drafts from the .ics: neither knows its trip, so the user picks one. */
function drafts() {
  return [
    {
      index: 0, type: 'train', provider: 'CP Comboios', confirmation_code: null, starts_at: '2026-11-11T09:30:00Z',
      ends_at: '2026-11-11T11:30:00Z', start_location: null, end_location: null, start_place_id: null, end_place_id: null,
      price_minor: null, currency: null, details: {}, trip_id: null, notes: [], confirmed_booking_id: null as string | null, dismissed: false,
    },
    {
      index: 1, type: 'activity', provider: 'Kayak tour', confirmation_code: null, starts_at: '2026-11-12T10:00:00Z',
      ends_at: '2026-11-12T12:00:00Z', start_location: null, end_location: null, start_place_id: null, end_place_id: null,
      price_minor: null, currency: null, details: {}, trip_id: null, notes: [], confirmed_booking_id: null as string | null, dismissed: false,
    },
  ]
}

function backend(api: Parameters<typeof serveSync>[0]) {
  const server = new FakeSyncServer({ trip })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, {
    body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }],
  })
  serveSync(api, server)
  return server
}

async function chooseFile(page: import('@playwright/test').Page, name: string, mimeType: string, buffer: Buffer) {
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Import from file' }).click()
  await (await chooser).setFiles({ name, mimeType, buffer })
}

test('imports a calendar file, edits and saves one draft, leaves the other out', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)
  const items = drafts()

  let uploadBody = ''
  api.mock('POST', '/api/inbox/files', {
    status: 201,
    respond: (request) => {
      uploadBody = request.postData() ?? ''
      return {
        id: 'f1', received_at: NOW, subject: '', sender: '', status: 'needs_review', error: null, raw_available: true,
        kind: 'file', file_name: 'two-bookings.ics', drafts: items,
      }
    },
  })
  api.mock('GET', '/api/inbox/emails', {
    respond: () => [
      {
        id: 'f1', received_at: NOW, subject: '', sender: '', status: 'needs_review', error: null, raw_available: true,
        kind: 'file', file_name: 'two-bookings.ics', drafts: items,
      },
    ],
  })
  let sent: { trip_id: string; booking: Record<string, unknown> } | undefined
  api.mock('POST', '/api/inbox/emails/f1/drafts/0/confirm', {
    respond: (request) => {
      sent = request.postDataJSON()
      items[0].confirmed_booking_id = 'b-train'
      server.addBooking('b-train', TRIP_ID, { ...sent!.booking, source: 'file', has_attachment: true })
      return { ...sent!.booking, id: 'b-train', trip_id: TRIP_ID, version: 1, has_attachment: true, source: 'file', original_missing: true }
    },
  })
  await page.goto(`/trips/${TRIP_ID}/bookings`)
  await expect(page.getByRole('heading', { name: 'Bookings' })).toBeVisible()
  await chooseFile(page, 'two-bookings.ics', 'text/calendar', readFileSync(ICS))

  await expect(page).toHaveURL(/\/inbox$/)
  await expect(page.getByRole('heading', { name: 'two-bookings.ics' })).toBeVisible()
  expect(uploadBody).toContain('name="trip_id"')
  expect(uploadBody).toContain(TRIP_ID)
  expect(uploadBody).toContain('two-bookings.ics')

  await page.getByRole('combobox', { name: 'Add to trip' }).selectOption(TRIP_ID)
  await page.getByRole('button', { name: 'Edit Train' }).click()
  await page.getByLabel('Seat').fill('14C')
  await page.getByRole('checkbox', { name: 'Add Kayak tour' }).uncheck()
  await page.getByRole('button', { name: 'Add 1 train' }).click()

  await expect(page.getByText('1 train added to Portugal')).toBeVisible()
  await expect(page.getByText("Booking saved. The original file couldn't be attached.")).toBeVisible()
  await expect(page.getByRole('link', { name: 'Open booking' })).toHaveAttribute('href', `/trips/${TRIP_ID}/bookings/b-train`)
  expect(sent?.trip_id).toBe(TRIP_ID)
  expect(sent?.booking).toMatchObject({ provider: 'CP Comboios', details: { seat: '14C' } })
  // the booking left out stays to be added later
  await expect(page.getByRole('checkbox', { name: 'Add Kayak tour' })).not.toBeChecked()

  await page.getByRole('link', { name: 'Back to bookings' }).click()
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}/bookings$`))
  const saved = page.getByRole('link', { name: /CP Comboios/ })
  await expect(saved).toBeVisible()
  await expect(saved.getByText('Ticket')).toBeVisible()
  await expect(page.getByText('Kayak tour')).toHaveCount(0)
})

test('an unsupported file shows the unsupported-type message and stays on the bookings page', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  api.mock('POST', '/api/inbox/files', {
    status: 415,
    body: { code: 'unsupported_file_type', message: 'Unsupported file type' },
  })

  await page.goto(`/trips/${TRIP_ID}/bookings`)
  await chooseFile(page, 'notes.txt', 'text/plain', Buffer.from('not a booking'))

  await expect(page.getByRole('alert')).toContainText("This file type can't be imported")
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}/bookings$`))
})

const waiting = {
  id: 'f1', received_at: NOW, subject: 'two-bookings.ics', sender: '', status: 'needs_review', error: null,
  raw_available: true, kind: 'file', file_name: 'two-bookings.ics', drafts: drafts(),
}

test('a file already waiting for review leads to the existing entry and says so', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  api.mock('POST', '/api/inbox/files', { body: { ...waiting, already_waiting: true } })
  api.mock('GET', '/api/inbox/emails', { body: [waiting] })

  await page.goto(`/trips/${TRIP_ID}/bookings`)
  await chooseFile(page, 'two-bookings.ics', 'text/calendar', readFileSync(ICS))

  await expect(page).toHaveURL(/\/inbox$/)
  await expect(page.getByRole('article', { name: 'two-bookings.ics' })).toHaveCount(1)
  await expect(page.getByText('This file is already waiting for review.')).toBeVisible()
})

test('a file whose bookings exist is imported again only on request', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  const uploads: (string | null)[] = []
  const record = (request: import('@playwright/test').Request) => uploads.push(new URL(request.url()).searchParams.get('again'))
  api.mock('POST', '/api/inbox/files', {
    status: 409,
    respond: (request) => {
      record(request)
      return { code: 'file_already_imported', message: 'x' }
    },
  })
  api.mock('GET', '/api/inbox/emails', { body: [waiting] })

  await page.goto(`/trips/${TRIP_ID}/bookings`)
  await chooseFile(page, 'two-bookings.ics', 'text/calendar', readFileSync(ICS))
  await expect(page.getByRole('alert')).toHaveText('The bookings from this file were already added.')
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}/bookings$`))
  expect(uploads).toEqual([null])

  api.mock('POST', '/api/inbox/files', {
    status: 201,
    respond: (request) => {
      record(request)
      return waiting
    },
  })
  await page.getByRole('button', { name: 'Import again' }).click()
  await expect(page).toHaveURL(/\/inbox$/)
  await expect(page.getByRole('article', { name: 'two-bookings.ics' })).toBeVisible()
  expect(uploads).toEqual([null, 'true'])
})

test('the import button is disabled offline with a hint', async ({ page, api }) => {
  api.signedIn()
  backend(api)

  await page.goto(`/trips/${TRIP_ID}/bookings`)
  const button = page.getByRole('button', { name: 'Import from file' })
  await expect(button).toBeEnabled()
  await page.context().setOffline(true)
  await expect(page.getByText('Importing a file needs a connection.')).toBeVisible()
  await expect(button).toBeDisabled()
})

/** A tiny PDF body: the server is mocked, so only the file name and type matter to the page. */
const PDF = Buffer.from('%PDF-1.4\n%%EOF\n')

const pendingPdf = {
  id: 'f2', received_at: NOW, subject: '', sender: '', status: 'pending', error: null, raw_available: true,
  kind: 'file', file_name: 'ticket.pdf', drafts: [],
}

test('a PDF without an AI key shows the AI key message with a link to AI settings', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  let uploadBody = ''
  api.mock('POST', '/api/inbox/files', {
    status: 403,
    respond: (request) => {
      uploadBody = request.postData() ?? ''
      return { code: 'AI_KEY_REQUIRED', message: 'An AI key is required' }
    },
  })

  await page.goto(`/trips/${TRIP_ID}/bookings`)
  await chooseFile(page, 'ticket.pdf', 'application/pdf', PDF)

  const alert = page.getByRole('alert')
  await expect(alert).toContainText('Add your AI key to import PDFs and screenshots.', { timeout: 30_000 })
  await expect(alert.getByRole('link', { name: 'AI settings' })).toHaveAttribute('href', '/settings/ai')
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}/bookings$`))
  expect(uploadBody).toContain('ticket.pdf')
})

test('a PDF read in the background shows Reading and turns into a review once extracted', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  let extracted = false
  api.mock('POST', '/api/inbox/files', { status: 202, body: pendingPdf })
  // the inbox list polls while an item is pending; the test flips the item to needs_review once Reading is seen
  api.mock('GET', '/api/inbox/emails', {
    respond: () => [extracted ? { ...pendingPdf, status: 'needs_review', drafts: drafts() } : pendingPdf],
  })

  await page.goto(`/trips/${TRIP_ID}/bookings`)
  await chooseFile(page, 'ticket.pdf', 'application/pdf', PDF)

  await expect(page).toHaveURL(/\/inbox$/)
  await expect(page.getByText('Reading…')).toBeVisible({ timeout: 30_000 })
  extracted = true
  await expect(page.getByRole('heading', { name: 'ticket.pdf' })).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText('Reading…')).toHaveCount(0)
  await expect(page.getByRole('combobox', { name: 'Add to trip' })).toBeVisible()
})

test('a file with no booking in it says so and offers to ignore it without a retry', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  const failed = {
    id: 'f3', received_at: NOW, subject: '', sender: '', status: 'failed', error: 'no_booking_found', raw_available: true,
    kind: 'file', file_name: 'restaurant.pdf', drafts: [],
  }
  api.mock('POST', '/api/inbox/files', { status: 202, body: { ...failed, status: 'pending', error: null } })
  api.mock('GET', '/api/inbox/emails', { body: [failed] })

  await page.goto(`/trips/${TRIP_ID}/bookings`)
  await chooseFile(page, 'restaurant.pdf', 'application/pdf', PDF)

  await expect(page).toHaveURL(/\/inbox$/)
  const card = page.getByRole('article', { name: 'restaurant.pdf' })
  await expect(card).toBeVisible({ timeout: 30_000 })
  await expect(card.getByRole('status')).toHaveText('No booking found in this file.')
  await expect(card.getByRole('button', { name: 'Ignore file' })).toBeEnabled()
  await expect(card.getByRole('button', { name: 'Retry' })).toHaveCount(0)
})
