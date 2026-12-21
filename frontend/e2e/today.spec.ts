import { type ApiMock, expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'
import { blockTiles, withoutWebGL } from './fixtures/tiles'

// The fixtures assume Lisbon wall-clock time (stops at 09:00, clock pinned to 08:00Z = 09:00 in summer).
test.use({ timezoneId: 'Europe/Lisbon' })

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: '2027-07-12', end_date: '2027-07-14', travel_style: 'road_trip',
  vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

function backend(api: ApiMock, withStay = false, withLodging = false): FakeSyncServer {
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addDay('d2', TRIP_ID, 1)
  server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-s2', 'Sintra', -9.38, 38.8)
  server.addPlace('p-s3', 'Cascais', -9.42, 38.7)
  server.addStop('s1', 'd1', 0, 'p-s1', { planned_arrival: '09:00:00' })
  server.addStop('s2', 'd2', 0, 'p-s2', { planned_arrival: '09:30:00' })
  server.addStop('s3', 'd2', 1, 'p-s3', { planned_arrival: '12:30:00' })
  server.addBooking('b1', TRIP_ID, { type: 'accommodation', provider: 'Hotel Sol', starts_at: '2027-07-13T14:00:00Z', ends_at: '2027-07-15T10:00:00Z' })
  if (withStay) {
    server.addStay('st1', TRIP_ID, 0, 'p-s2', 2)
    server.days.find((d) => d.id === 'd1')!.stay_id = 'st1'
    server.days.find((d) => d.id === 'd2')!.stay_id = 'st1'
  }
  if (withLodging) {
    server.addLodging('l1', TRIP_ID, 'p-s3', { booking_id: 'b1' })
    for (const d of server.days) d.lodging_id = 'l1'
    server.bookings.find((b) => b.id === 'b1')!.details = { check_in_time: '15:00' }
  }
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  // The plan view recomputes missing legs when it mounts; whether that fires before the test ends is a race.
  api.mock('POST', `/api/trips/${TRIP_ID}/legs/recompute`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/days/d2/schedule`, { status: 404, body: { code: 'not_found', message: 'x' } })
  api.mock('GET', '/api/auth/me', { body: { id: 'u1', email: 'ada@example.com', display_name: '', home_currency: 'EUR', locale: 'en', theme: 'system' } })
  api.mock('GET', '/api/documents', {
    body: [{ id: 'doc1', kind: 'passport', title: 'Passport', expires_on: '2027-07-13', trip_id: null, content_type: 'application/pdf', size: 1, created_at: NOW }],
  })
  api.mock('GET', '/api/ai-settings', {
    body: { active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid', hint: null, base_url: null, model: null }] },
  })
  return server
}

test('opening a trip during its dates lands on Today, and the overview stays reachable', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  await withoutWebGL(page)
  await page.clock.setFixedTime('2027-07-13T08:00:00Z') // Lisbon 09:00, day 2
  await page.goto(`/trips/${TRIP_ID}`)
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}/today$`))
  await expect(page.getByRole('heading', { name: /Day 2/ })).toBeVisible()
  const stops = page.getByRole('list', { name: "Today's stops" }).getByRole('listitem')
  await expect(stops).toHaveCount(2)
  await expect(stops.nth(0)).toContainText('Sintra')
  await expect(page.getByRole('region', { name: 'Next leg' })).toContainText('Sintra')
  await expect(page.getByRole('link', { name: 'Open in maps' })).toHaveAttribute('href', /^https:\/\/www\.google\.com\/maps\/dir\//)

  await expect(page.getByText(/^Sunrise .* · Sunset .*$/)).toHaveText('Sunrise 06:24 AM · Sunset 09:03 PM') // last stop Cascais, Lisbon zone

  const bookings = page.getByRole('list', { name: "Today's bookings" }).getByRole('listitem')
  await expect(bookings).toHaveCount(1)
  await expect(bookings.first()).toContainText('Hotel Sol')
  await expect(bookings.first()).toContainText('Check-in 15:00') // Lisbon summer time

  const spending = page.getByRole('region', { name: "Today's spending" })
  await expect(spending).toBeVisible()
  await expect(spending.getByRole('button', { name: 'Add expense' })).toBeVisible()

  // Desktop: Today sits in the panel, scrolls there without horizontal overflow, and has no back link (the rail replaces it).
  const panel = page.locator('.trip-shell__panel')
  await expect(panel.locator('.today')).toBeVisible()
  // The trip title is in the shared panel header once; the page heading names the section.
  await expect(panel.getByRole('heading', { name: 'Today', level: 1 })).toBeVisible()
  await expect(panel.locator('.trip-panel-header').getByText('Portugal', { exact: true })).toHaveCount(1)
  await expect(panel.getByRole('heading', { name: 'Portugal', level: 1 })).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'Trip overview' })).toHaveCount(0)
  expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)

  // Back to the overview through the rail: no redirect loop.
  await page.locator('.trip-rail').getByRole('link', { name: 'Plan' }).click()
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}\\?overview=true$`))
  await expect(page.getByRole('region', { name: 'Day plan' })).toBeVisible()
  await expect(page).not.toHaveURL(/today/)
})

test('on desktop the rail Plan link opens Plan during the trip dates instead of bouncing back to Today', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  await withoutWebGL(page)
  await page.clock.setFixedTime('2027-07-13T08:00:00Z')
  await page.goto(`/trips/${TRIP_ID}`)
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}/today$`))
  const rail = page.locator('.trip-rail')
  await rail.getByRole('link', { name: 'Plan' }).click()
  await expect(page.getByRole('region', { name: 'Day plan' })).toBeVisible()
  await expect(page).not.toHaveURL(/today/)
  await expect(rail.getByRole('link', { name: 'Plan' })).toHaveAttribute('aria-current', 'page')
})

test('outside the trip dates the trip opens on the overview and Today shows an empty state', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  await withoutWebGL(page)
  await page.clock.setFixedTime('2027-06-01T12:00:00Z')
  await page.goto(`/trips/${TRIP_ID}`)
  await expect(page.getByRole('heading', { name: 'Portugal', level: 1 })).toBeVisible()
  await expect(page).not.toHaveURL(/today/)
  await page.locator('.trip-rail').getByRole('link', { name: 'Today' }).click()
  await expect(page.getByText(/starts in 41 days/)).toBeVisible()
  await expect(page.getByRole('region', { name: /1 document expires/ })).toContainText('Passport')
})

test('Today names the current stay and the night number', async ({ page, api }) => {
  api.signedIn()
  backend(api, true)
  await blockTiles(page)
  await withoutWebGL(page)
  await page.clock.setFixedTime('2027-07-13T08:00:00Z') // Lisbon 09:00, day 2 = second night at Sintra
  await page.goto(`/trips/${TRIP_ID}/today`)
  await expect(page.getByRole('heading', { name: /Day 2/ })).toBeVisible()
  await expect(page.getByText('Sintra · Night 2 of 2')).toBeVisible()
})

test('Today shows tonight\'s lodging with night number and opens it in maps', async ({ page, api }) => {
  api.signedIn()
  backend(api, false, true)
  await blockTiles(page)
  await withoutWebGL(page)
  await page.clock.setFixedTime('2027-07-13T08:00:00Z') // day 2 = second night at Cascais
  await page.goto(`/trips/${TRIP_ID}/today`)
  const lodging = page.getByRole('region', { name: "Tonight's lodging" })
  await expect(lodging).toContainText('Night 2 of 2')
  await expect(lodging.getByRole('link', { name: /Cascais/ })).toHaveAttribute('href', /^https:\/\/www\.google\.com\/maps\/dir\//)
})

test('Today offers a transit plan for now on a city trip next leg', async ({ page, api }) => {
  api.signedIn()
  api.mock('GET', '/api/auth/config', {
    body: { dev_login: false, transit_plans: true, transit_sources_url: 'https://transitous.org/sources' },
  })
  const requested: string[] = []
  api.mock('GET', `/api/trips/${TRIP_ID}/transit`, {
    respond: (request) => {
      requested.push(new URL(request.url()).searchParams.get('at') ?? '')
      return {
        status: 'ok',
        departure: '2027-07-13T08:05:00+00:00',
        arrival: '2027-07-13T08:40:00+00:00',
        duration_s: 2100,
        transfers: 0,
        sources_url: 'https://transitous.org/sources',
        parts: [
          { mode: 'transit', from_name: 'Lisbon', to_name: 'Sintra', departure: '2027-07-13T08:05:00+00:00', arrival: '2027-07-13T08:40:00+00:00', duration_s: 2100, line_short_name: '15E', line_name: null, transit_mode: 'tram', headsign: 'Algés' },
        ],
      }
    },
  })
  const server = new FakeSyncServer({ trip: { ...trip, travel_style: 'city_trip', vehicle_profile: null }, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addDay('d2', TRIP_ID, 1)
  server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-s2', 'Sintra', -9.38, 38.8)
  server.addStop('s1', 'd1', 0, 'p-s1', { planned_arrival: '09:00:00' })
  server.addStop('s2', 'd2', 0, 'p-s2', { planned_arrival: '09:30:00' })
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('POST', `/api/trips/${TRIP_ID}/legs/recompute`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/days/d2/schedule`, { status: 404, body: { code: 'not_found', message: 'x' } })
  api.mock('GET', '/api/auth/me', { body: { id: 'u1', email: 'ada@example.com', display_name: '', home_currency: 'EUR', locale: 'en', theme: 'system' } })
  api.mock('GET', '/api/ai-settings', {
    body: { active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid', hint: null, base_url: null, model: null }] },
  })
  await blockTiles(page)
  await withoutWebGL(page)
  await page.clock.setFixedTime('2027-07-13T08:03:00Z')
  await page.goto(`/trips/${TRIP_ID}/today`)
  const next = page.getByRole('region', { name: 'Next leg' })
  await next.getByRole('button', { name: 'Transit now' }).click()
  await expect(next.getByTestId('transit-summary')).toContainText('35 min')
  await expect(next.getByTestId('transit-part')).toContainText('Tram 15E')
  await expect(next.getByRole('link', { name: 'Transit data: Transitous' })).toHaveAttribute('href', 'https://transitous.org/sources')
  await expect(next.getByRole('link', { name: '© OpenStreetMap contributors' })).toBeVisible()
  expect(requested[0]).toBe('2027-07-13T08:00:00.000Z')
  await expect(next.getByRole('button', { name: 'Refresh' })).toBeVisible()
})

test('Today says routing is unavailable and Retry asks the server again', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)
  server.legs = [] // no routed legs yet, so Today asks the server to route them
  let recomputes = 0
  api.mock('POST', `/api/trips/${TRIP_ID}/legs/recompute`, {
    respond: () => {
      recomputes += 1
      return { code: 'routing_unavailable', message: 'Routing is unavailable.' }
    },
    status: 502,
  })
  await blockTiles(page)
  await withoutWebGL(page)
  await page.clock.setFixedTime('2027-07-13T08:00:00Z')
  await page.goto(`/trips/${TRIP_ID}/today`)
  const next = page.getByRole('region', { name: 'Next leg' })
  await expect(next).toContainText('Routing unavailable')
  const retry = next.getByRole('button', { name: 'Retry' })
  await expect(retry).toBeVisible()
  await expect.poll(() => recomputes).toBeGreaterThan(0)
  const before = recomputes
  await retry.click()
  await expect.poll(() => recomputes).toBeGreaterThan(before)
})

const expense = (id: string, spent_on: string, amount_minor: number, note: string) => ({
  id, version: 1, trip_id: TRIP_ID, day_id: null, booking_id: null, paid_by_user_id: 'u1', category: 'food',
  amount_minor, currency: 'EUR', amount_trip_minor: amount_minor, fx_rate: '1', spent_on, note,
  split_method: 'none', shares: [], created_at: NOW, updated_at: NOW, deleted_at: null,
})

test('Today on a day without stops still shows its bookings and what was spent against the budget', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)
  Object.assign(server.trips[0], { daily_budget_minor: 10000, daily_budget_currency: 'EUR' })
  server.addDay('d3', TRIP_ID, 2) // 2027-07-14, no stops
  server.addBooking('b2', TRIP_ID, { type: 'other', provider: 'Casa da Musica', starts_at: '2027-07-14T10:00:00Z', ends_at: '2027-07-14T12:00:00Z' })
  server.expenses.push(expense('x-today', '2027-07-14', 4200, 'Lunch'), expense('x-other', '2027-07-13', 9900, 'Dinner'))
  await blockTiles(page)
  await page.clock.setFixedTime('2027-07-14T08:00:00Z')
  await page.goto(`/trips/${TRIP_ID}/today`)
  await expect(page.getByRole('heading', { name: /Day 3/ })).toBeVisible()
  await expect(page.getByText('Nothing planned for today')).toBeVisible()
  await expect(page.getByRole('list', { name: "Today's stops" })).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Next leg' })).toHaveCount(0)
  const bookings = page.getByRole('list', { name: "Today's bookings" })
  await expect(bookings).toContainText('Casa da Musica')
  await expect(bookings).toContainText('Hotel Sol')
  const spending = page.getByRole('region', { name: "Today's spending" })
  await expect(spending).toContainText('€42.00 of €100.00') // only today's expense counts
  await expect(spending).not.toContainText('Over budget')
  await expect(spending.getByRole('button', { name: 'Add expense' })).toBeVisible()
})

function cityBackend(api: ApiMock, travelStyle: string): void {
  const server = new FakeSyncServer({ trip: { ...trip, travel_style: travelStyle }, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addDay('d2', TRIP_ID, 1)
  server.addPlace('p-s1', 'Alfama', -9.13, 38.71)
  server.addPlace('p-s2', 'Belem', -9.2, 38.69)
  server.addStop('s1', 'd1', 0, 'p-s1', { planned_arrival: '09:00:00' })
  server.addStop('s2', 'd1', 1, 'p-s2', { planned_arrival: '12:00:00' })
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('POST', `/api/trips/${TRIP_ID}/legs/recompute`, { body: [] })
}

test('on a city trip Today links the next leg to Google Maps public transport directions', async ({ page, api }) => {
  api.signedIn()
  cityBackend(api, 'city_trip')
  await blockTiles(page)
  await withoutWebGL(page)
  await page.clock.setFixedTime('2027-07-12T09:30:00Z') // Lisbon 10:30, day 1: Alfama is done, Belem is next
  await page.goto(`/trips/${TRIP_ID}/today`)
  const next = page.getByRole('region', { name: 'Next leg' })
  await expect(next).toContainText('Belem')
  const link = next.getByRole('link', { name: 'Take transit' })
  await expect(link).toHaveAttribute(
    'href',
    'https://www.google.com/maps/dir/?api=1&origin=38.71%2C-9.13&destination=38.69%2C-9.2&travelmode=transit',
  )
  await expect(link).toHaveAttribute('target', '_blank')
})

test('on a road trip Today offers no take-transit link on the next leg', async ({ page, api }) => {
  api.signedIn()
  cityBackend(api, 'road_trip')
  await blockTiles(page)
  await withoutWebGL(page)
  await page.clock.setFixedTime('2027-07-12T09:30:00Z')
  await page.goto(`/trips/${TRIP_ID}/today`)
  const next = page.getByRole('region', { name: 'Next leg' })
  await expect(next).toContainText('Belem')
  await expect(next.getByRole('link', { name: 'Open in maps' })).toBeVisible()
  await expect(next.getByRole('link', { name: 'Take transit' })).toHaveCount(0)
})
