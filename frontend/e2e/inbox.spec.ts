import type { Locator, Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { pinClock } from './fixtures/clock'
import { draft, fourFlights, inboxFile, serveInbox } from './fixtures/inbox'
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

const trainDraft = {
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
        error: null, raw_available: true, drafts: [{ ...trainDraft, confirmed_booking_id: confirmed ? 'b-new' : null }],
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
      { id: 'e1', received_at: NOW, subject: 'Your train ticket', sender: 'noreply@cp.example', status: 'needs_review', error: null, raw_available: true, drafts: [trainDraft] },
    ],
  })

  await page.goto('/inbox')
  await expect(page.getByRole('button', { name: 'Add 1 train' })).toBeEnabled()
  await page.context().setOffline(true)
  await expect(page.getByText('You are offline. Reviewing imported bookings needs a connection.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Add 1 train' })).toBeDisabled()
})

const hotel = () =>
  draft(0, {
    type: 'accommodation', provider: 'Jianguo Garden Hotel', confirmation_code: null, starts_at: '2027-04-03T07:00:00Z',
    ends_at: '2027-04-08T04:00:00Z', start_location: 'Beijing', price_minor: 41200,
  })

async function box(locator: Locator) {
  const b = await locator.boundingBox()
  if (!b) throw new Error('not visible')
  return { ...b, right: b.x + b.width, bottom: b.y + b.height, middle: b.y + b.height / 2 }
}

const noSidewaysScroll = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)

test('on a wide screen the journeys are left of the summary and a leg is one line', async ({ page, api }) => {
  serveInbox(api, [inboxFile('f1', fourFlights())])
  await page.setViewportSize({ width: 1400, height: 900 })
  await page.goto('/inbox')

  const card = page.getByRole('article', { name: 'Hamburg to Beijing and back' })
  await expect(card).toBeVisible()
  expect((await box(card)).width).toBeGreaterThan(900)

  const leg = card.getByRole('listitem').filter({ hasText: 'TK 1662' })
  const departure = await box(leg.getByText('02:55 PM'))
  const duration = await box(leg.getByText('3 h 15 min'))
  const arrival = await box(leg.getByText('07:10 PM'))
  // one line: departure and arrival start level, the duration sits between them within the same row
  expect(Math.abs(departure.y - arrival.y)).toBeLessThan(2)
  expect(duration.x).toBeGreaterThan(departure.right)
  expect(duration.right).toBeLessThan(arrival.x)
  expect(duration.middle).toBeGreaterThan(departure.y)
  expect(duration.middle).toBeLessThan(departure.bottom + departure.height)

  const edit = await box(card.getByRole('button', { name: 'Edit TK 1662' }))
  const trip = card.getByRole('combobox', { name: 'Add to trip' })
  const add = card.getByRole('button', { name: 'Add 4 flights' })
  for (const summary of [trip, card.getByText('€1,184.60'), add]) expect((await box(summary)).x).toBeGreaterThan(edit.right)
  // both columns start at the top of the card
  expect((await box(trip)).y - (await box(card)).y).toBeLessThan(80)
  const ignore = card.getByRole('button', { name: 'Ignore file' })
  expect((await box(ignore)).y).toBeGreaterThan((await box(add)).bottom)

  // the keyboard goes down the bookings, then down the summary
  await card.getByRole('button', { name: 'Edit TK 1663' }).focus()
  for (const next of [trip, card.getByRole('button', { name: 'Edit booking code and price' }), add, ignore]) {
    await page.keyboard.press('Tab')
    await expect(next).toBeFocused()
  }

  // editing opens inside the left column
  await card.getByRole('button', { name: 'Edit TK 88' }).click()
  // the longer "Close" leaves the open leg's columns where the others are
  expect((await box(card.getByText('01:55 PM'))).x).toBeCloseTo((await box(card.getByText('07:10 PM'))).x, 0)
  expect((await box(card.getByRole('group').filter({ has: page.getByLabel('Seat') }))).right).toBeLessThan((await box(trip)).x)

  await page.setViewportSize({ width: 1024, height: 800 })
  expect(await noSidewaysScroll(page)).toBe(true)
  expect((await box(card)).right).toBeLessThanOrEqual(1024)

  // narrowing below the breakpoint and back keeps what was typed and where the focus was
  const seat = page.getByLabel('Seat')
  for (const target of [seat, trip]) {
    await seat.fill('14C')
    await target.focus()
    for (const width of [900, 1200]) {
      await page.setViewportSize({ width, height: 800 })
      await expect(page.locator('.import')).toHaveAttribute('data-layout', width < 1024 ? 'phone' : 'desktop')
      await expect(target).toBeFocused()
      await expect(seat).toHaveValue('14C')
    }
  }
})

test('four flights are added with one click and one total price, then the email is gone', async ({ page, api }) => {
  const { sent } = serveInbox(api, [inboxFile('f1', fourFlights())])
  await page.setViewportSize({ width: 1400, height: 900 })
  await page.goto('/inbox')

  await page.getByRole('button', { name: 'Add 4 flights' }).click()
  await expect(page.getByRole('heading', { name: '4 flights added to China in April' })).toBeVisible()
  expect(sent.map((s) => s.index)).toEqual([0, 1, 2, 3])
  expect(sent.map((s) => s.booking.price_minor)).toEqual([118460, null, null, null])
  await expect(page.getByRole('article')).toHaveCount(0)

  await page.getByRole('link', { name: 'Open bookings' }).click()
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}/bookings$`))
  await expect(page.getByText('Turkish Airlines').first()).toBeVisible()
})

test('a hotel card and a failed file fill their width on a wide screen', async ({ page, api }) => {
  serveInbox(api, [
    inboxFile('f1', [hotel()], { file_name: 'hotel.pdf' }),
    inboxFile('f2', [], { file_name: 'scan-0412.pdf', status: 'failed', error: 'file_unreadable' }),
  ])
  await page.setViewportSize({ width: 1400, height: 900 })
  await page.goto('/inbox')

  const card = page.getByRole('article', { name: 'Jianguo Garden Hotel' })
  const add = card.getByRole('button', { name: 'Add hotel' })
  await expect(add).toBeVisible()
  const edit = await box(card.getByRole('button', { name: 'Edit Jianguo Garden Hotel' }))
  expect((await box(add)).x).toBeGreaterThan(edit.right)
  expect((await box(card)).right - (await box(add)).right).toBeLessThan(48)

  const failed = page.getByRole('article', { name: 'scan-0412.pdf' })
  await expect(failed.getByRole('button', { name: 'Ignore file' })).toBeVisible()
  expect((await box(failed)).width).toBeGreaterThan(900)
  expect(await noSidewaysScroll(page)).toBe(true)
})

test('a flight left out is added after a reload, and one price was sent in all', async ({ page, api }) => {
  const { sent } = serveInbox(api, [inboxFile('f1', fourFlights())])
  await page.goto('/inbox')

  await page.getByRole('checkbox', { name: /^Add TK 1663,/ }).uncheck()
  await page.getByRole('button', { name: 'Add 3 flights' }).click()
  await expect(page.getByText('1 flight left to review')).toBeVisible()

  await page.reload()
  await page.getByRole('button', { name: 'Add 1 flight' }).click()
  await expect(page.getByRole('heading', { name: '1 flight added to China in April' })).toBeVisible()
  expect(sent.map((s) => s.index)).toEqual([0, 1, 2, 3])
  expect(sent.map((s) => s.booking.price_minor)).toEqual([118460, null, null, null])
})
