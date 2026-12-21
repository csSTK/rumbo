import { expect, test } from './fixtures/api'
import { countDexieRows } from './fixtures/dexie'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'
import { blockTiles, withoutWebGL } from './fixtures/tiles'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2027-06-01T10:00:00Z'
const trip = {
  id: TRIP_ID, title: 'Iberia by camper', start_date: '2027-07-10', end_date: '2027-07-11', travel_style: 'road_trip',
  vehicle_profile: 'camper', max_drive_minutes_per_day: 240, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}

const place = (id: string, name: string, longitude: number, latitude: number, category: string) => ({
  id, name, longitude, latitude, address: null, country_code: 'ES', timezone: 'Europe/Madrid', category,
})
const candidate = (p: ReturnType<typeof place>, category: string, distance_m: number) => ({
  place: p, category, distance_m, services: null, has_charger_nearby: false,
})

const parkingA = place('c-park-a', 'Area Camper Burgos', -3.7, 42.34, 'overnight_parking')
const hostelA = place('c-hostel-a', 'Hostel Burgos', -3.71, 42.35, 'hostel')
const parkingB = place('c-park-b', 'Parking Zaragoza', -0.88, 41.65, 'overnight_parking')
const hostelB = place('c-hostel-b', 'Hostel Zaragoza', -0.89, 41.66, 'hostel')

const suggestions = {
  travel_style: 'road_trip', limit_minutes: 240, total_minutes: 600,
  nights: [
    { index: 1, longitude: -3.7, latitude: 42.34, drive_minutes: 200, stop_ids: ['s1'], candidates: [candidate(parkingA, 'overnight_parking', 1200), candidate(hostelA, 'hostel', 2500)] },
    { index: 2, longitude: -0.88, latitude: 41.65, drive_minutes: 200, stop_ids: ['s2'], candidates: [candidate(parkingB, 'overnight_parking', 900), candidate(hostelB, 'hostel', 1800)] },
  ],
  last_part_minutes: 200, last_part_stop_ids: ['s3'],
}

function seed() {
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addPlace('p-madrid', 'Madrid', -3.7, 40.4)
  server.addPlace('p-bilbao', 'Bilbao', -2.93, 43.26)
  server.addPlace('p-seville', 'Seville', -5.98, 37.39)
  server.addPlace('p-valencia', 'Valencia', -0.38, 39.47)
  for (const c of [parkingA, hostelA, parkingB, hostelB]) server.addPlace(c.id, c.name, c.longitude, c.latitude)
  server.addDay('d1', TRIP_ID, 0)
  server.addDay('d2', TRIP_ID, 1)
  server.addStop('s1', 'd1', 0, 'p-madrid')
  server.addStop('s2', 'd1', 1, 'p-bilbao')
  server.addStop('s3', 'd1', 2, 'p-seville')
  server.addStop('s4', 'd2', 0, 'p-valencia')
  return server
}

type Api = Parameters<Parameters<typeof test>[2]>[0]['api']

function backend(api: Api, server: FakeSyncServer) {
  serveSync(api, server)
  // The fake server's legs never overrun, so the warning is mocked: it shows while day 1 is a single day.
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, {
    respond: () =>
      server.days.some((d) => d.id === 'd1' && !d.deleted_at) && server.days.filter((d) => !d.deleted_at).length === 2
        ? [{ severity: 'warning', day_id: 'd1', stop_id: null, code: 'drive_time_exceeded', message: 'Day 1 has 10 h of driving.' }]
        : [],
  })
  api.mock('POST', `/api/trips/${TRIP_ID}/days/d1/overnight-suggestions`, { body: suggestions })
}

const liveDays = (server: FakeSyncServer) =>
  server.days.filter((d) => !d.deleted_at).sort((a, b) => (a.position as number) - (b.position as number))

async function openSplit(page: import('@playwright/test').Page) {
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Warning: Day 1 has 10 h of driving.' }).click()
  await sheet.getByRole('region', { name: 'Warning details' }).getByRole('button', { name: 'Split this drive' }).click()
  const dialog = page.getByRole('dialog', { name: 'Split this drive' })
  await expect(dialog.getByRole('group', { name: 'Night 2' })).toBeVisible()
  return { sheet, dialog }
}

test.beforeEach(async ({ page, api }) => {
  await page.clock.setFixedTime(NOW) // before the trip, so the Plan view is not replaced by Today
  await withoutWebGL(page)
  await blockTiles(page)
  api.signedIn()
})

test('split a long camper drive: pick the second candidate of night 2, apply, then undo', async ({ page, api }) => {
  const server = seed()
  backend(api, server)
  const { sheet, dialog } = await openSplit(page)

  // Two nights, overnight parking first.
  await expect(dialog.getByRole('group')).toHaveCount(2)
  await expect(dialog.getByRole('group', { name: 'Night 1' }).getByRole('radio').first()).toBeChecked()
  await expect(dialog.getByRole('group', { name: 'Night 1' }).locator('label').first()).toContainText('Area Camper Burgos')
  await expect(dialog.getByRole('group', { name: 'Night 1' }).locator('label').first()).toContainText('Overnight parking')
  await expect(dialog.getByRole('group', { name: 'Night 2' }).locator('label').first()).toContainText('Parking Zaragoza')

  await dialog.getByRole('group', { name: 'Night 2' }).getByRole('radio', { name: /Hostel Zaragoza/ }).check()
  await dialog.getByRole('button', { name: 'Split the drive' }).click()
  await expect(dialog).toHaveCount(0)

  // The itinerary: two new days after day 1 (four in all), the old day 2 moved to day 4 and its date shifted.
  await expect(sheet.getByRole('button', { name: /^Day 4/ })).toBeVisible()
  await expect(sheet.getByRole('button', { name: /^Day 4/ })).toContainText('13') // Jul 11 became Jul 13
  await expect(sheet.getByRole('button', { name: /^Day 5/ })).toHaveCount(0)
  // The Undo notice sits in the open day (day 1).
  await sheet.getByRole('button', { name: /^Day 1/ }).click()
  await expect(sheet.getByRole('status').filter({ hasText: 'Drive split into several days.' })).toBeVisible()

  // The fake sync server received days, sleep stops, lodgings and the end date.
  await expect.poll(() => liveDays(server).length).toBe(4)
  await expect.poll(() => server.lodgings.filter((l) => !l.deleted_at).map((l) => l.place_id).sort()).toEqual(['c-hostel-b', 'c-park-a'].sort())
  const days = liveDays(server)
  expect(days.map((d) => d.id)[0]).toBe('d1')
  expect(days[3].id).toBe('d2')
  await expect.poll(() => server.trips[0].end_date).toBe('2027-07-13')
  const sleeping = server.stops.filter((s) => !s.deleted_at && s.kind === 'sleep').map((s) => s.place_id).sort()
  expect(sleeping).toEqual(['c-hostel-b', 'c-park-a'])
  expect(server.liveStops('d1').map((s) => s.id)).toContain('s1')
  // Night 1 ends day 1, night 2 ends day 2 of the split; the last part has no night of its own.
  expect(days.map((d) => !!d.lodging_id)).toEqual([true, true, false, false])
  expect(server.liveStops(days[1].id as string).map((s) => s.id)).toContain('s2')
  expect(server.liveStops(days[2].id as string).map((s) => s.id)).toContain('s3')

  // The warning is gone.
  await expect(sheet.getByRole('button', { name: /has 10 h of driving/ })).toHaveCount(0)

  // Undo restores the original day list.
  await sheet.getByRole('button', { name: 'Undo' }).click()
  await expect.poll(() => liveDays(server).map((d) => d.id)).toEqual(['d1', 'd2'])
  await expect.poll(() => server.trips[0].end_date).toBe('2027-07-11')
  await expect.poll(() => server.lodgings.filter((l) => !l.deleted_at).length).toBe(0)
  await expect.poll(() => server.liveStops('d1').map((s) => s.id)).toEqual(['s1', 's2', 's3'])
  await expect(sheet.getByRole('button', { name: /^Day 4/ })).toHaveCount(0)
  await expect(sheet.getByRole('button', { name: 'Undo' })).toHaveCount(0)
})

test('apply while offline with the preview open, then the changes sync when back online', async ({ page, api, context }) => {
  const server = seed()
  backend(api, server)
  const { sheet, dialog } = await openSplit(page)

  await context.setOffline(true)
  await dialog.getByRole('button', { name: 'Split the drive' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(sheet.getByRole('button', { name: /^Day 4/ })).toBeVisible()

  // Locally: shifted dates, sleep stops and lodgings are all in the store, and the outbox holds them.
  await expect(sheet.getByRole('button', { name: /^Day 2/ })).toContainText('11')
  await expect(sheet.getByRole('button', { name: /^Day 3/ })).toContainText('12')
  await expect(sheet.getByRole('button', { name: /^Day 4/ })).toContainText('13')
  await expect.poll(() => countDexieRows(page, 'outbox')).toBeGreaterThan(0)
  const local = await page.evaluate(async () => {
    const dbModule = '/src/shared/offline/db.ts'
    const { db } = await import(/* @vite-ignore */ dbModule)
    type Row = { id: string; position: number; place_id: string; kind: string; lodging_id: string | null; deleted_at?: string | null }
    const live = (rows: Row[]) => rows.filter((r) => !r.deleted_at)
    const days = live(await db.days.toArray()).sort((a, b) => a.position - b.position)
    const trips = await db.trips.toArray()
    return {
      dayIds: days.map((d) => d.id),
      withLodging: days.map((d) => !!d.lodging_id),
      endDate: trips[0]?.end_date,
      sleeping: live(await db.stops.toArray()).filter((s) => s.kind === 'sleep').map((s) => s.place_id).sort(),
      lodgings: live(await db.lodgings.toArray()).map((l) => l.place_id).sort(),
    }
  })
  expect(local.dayIds).toHaveLength(4)
  expect(local.dayIds[0]).toBe('d1')
  expect(local.dayIds[3]).toBe('d2')
  expect(local.withLodging).toEqual([true, true, false, false])
  expect(local.endDate).toBe('2027-07-13')
  expect(local.sleeping).toEqual(['c-park-a', 'c-park-b'])
  expect(local.lodgings).toEqual(['c-park-a', 'c-park-b'])
  // The server saw none of it while offline.
  expect(liveDays(server).length).toBe(2)

  await context.setOffline(false)
  await expect.poll(() => liveDays(server).length, { timeout: 30_000 }).toBe(4)
  await expect.poll(() => server.lodgings.filter((l) => !l.deleted_at).map((l) => l.place_id).sort()).toEqual(['c-park-a', 'c-park-b'])
  await expect.poll(() => server.stops.filter((s) => !s.deleted_at && s.kind === 'sleep').length).toBe(2)
  await expect.poll(() => countDexieRows(page, 'outbox')).toBe(0)
})

test('opening the preview while offline says a connection is needed and sends no request', async ({ page, api, context }) => {
  const server = seed()
  backend(api, server)
  const suggestionRequests: string[] = []
  page.on('request', (r) => {
    if (r.url().includes('overnight-suggestions')) suggestionRequests.push(r.url())
  })
  await page.goto(`/trips/${TRIP_ID}`)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Warning: Day 1 has 10 h of driving.' }).click()
  await context.setOffline(true)
  await sheet.getByRole('region', { name: 'Warning details' }).getByRole('button', { name: 'Split this drive' }).click()
  const dialog = page.getByRole('dialog', { name: 'Split this drive' })
  await expect(dialog.getByText('Splitting a drive needs a connection to look for places to sleep.')).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Split the drive' })).toHaveCount(0)
  expect(suggestionRequests).toEqual([])
})
