import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: '2027-06-01', end_date: '2027-06-03', travel_style: 'road_trip',
  vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW,
}
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64')

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 } })
      : route.fulfill({ status: 200, body: '' }),
  )
  await page.route(/\/api\/trips\/[^/]+\/photos\/[^/]+\/(thumb|file)$/, (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PNG }))
}

function backend(api: Parameters<typeof serveSync>[0], role: 'owner' | 'viewer', landscapeOnDay2 = 0) {
  const server = new FakeSyncServer({ trip: { ...trip, role }, role })
  for (const [i, d] of ['d1', 'd2', 'd3'].entries()) server.addDay(d, TRIP_ID, i)
  server.addPlace('p1', 'Lisbon', -9.14, 38.72)
  server.addPlace('p2', 'Evora', -7.91, 38.57)
  server.addStop('s1', 'd1', 0, 'p1')
  server.addStop('s2', 'd2', 0, 'p2')
  server.journal_entries.push({ id: 'e1', version: 1, day_id: 'd1', author_user_id: 'u1', text: 'Pasteis de nata for breakfast', created_at: NOW, updated_at: NOW, deleted_at: null })
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', '/api/auth/me', { body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' } })
  for (const d of ['d1', 'd2', 'd3']) {
    api.mock('GET', `/api/trips/${TRIP_ID}/days/${d}/photos`, {
      body: d === 'd2' ? d2Photos(landscapeOnDay2) : [],
    })
  }
  return server
}

const photoRow = (id: string, width: number, height: number, caption: string, createdAt: string) => ({
  id, day_id: 'd2', uploader_user_id: 'u1', width, height, taken_at: null, caption, content_type: 'image/png', created_at: createdAt,
})
const d2Photos = (landscape: number) =>
  landscape === 0
    ? [photoRow('p1', 1, 1, 'Evora square', NOW)]
    : Array.from({ length: landscape }, (_, i) => photoRow(`l${i}`, 3, 2, `Evora wide ${i + 1}`, `2026-11-09T10:00:0${i}Z`))

// The button is named 'Preparing…' (and disabled) until every map snapshot and image settled. With the stubbed tiles
// each snapshot goes idle in about 1 s (it does not run into the 8 s cap of routeSnapshot.ts); measured on a quiet
// machine: enabled 2.8 to 4.2 s after the content is visible. 15 s leaves about 3x room for a loaded run and stays
// well below the 30 s test timeout.
const READY = { timeout: 15_000 }

const pageCount = (pdf: Buffer) => (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length

for (const role of ['owner', 'viewer'] as const) {
  test(`the story renders for a ${role} and prints to a multi-page A4 PDF`, async ({ page, api }) => {
    api.signedIn()
    backend(api, role)
    await blockTiles(page)

    await page.goto(`/trips/${TRIP_ID}/story`)
    await expect(page.getByRole('heading', { level: 1, name: 'Portugal' })).toBeVisible()
    await expect(page.getByRole('heading', { level: 2, name: 'Day 1' })).toBeVisible()
    await expect(page.getByRole('heading', { level: 2, name: 'Day 2' })).toBeVisible()
    // Day 3 has nothing to show.
    await expect(page.getByRole('heading', { level: 2, name: 'Day 3' })).toHaveCount(0)
    await expect(page.getByText('Pasteis de nata for breakfast')).toBeVisible()
    await expect(page.getByRole('img', { name: 'Evora square' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Save as PDF' })).toBeEnabled(READY)

    // Print media: no toolbar, cover and each day on their own page (3 pages).
    const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true })
    expect(pageCount(pdf)).toBe(3)
    await page.emulateMedia({ media: 'print' })
    await expect(page.getByRole('button', { name: 'Save as PDF' })).toBeHidden()
  })
}

test('the story is a photobook: cover with hero photo, day pages split over sheets, print waits for images', async ({ page, api }) => {
  api.signedIn()
  backend(api, 'owner', 5)
  await blockTiles(page)

  await page.goto(`/trips/${TRIP_ID}/story`)
  const cover = page.locator('.story__cover')
  await expect(cover.getByRole('heading', { level: 1, name: 'Portugal' })).toBeVisible()
  await expect(cover.getByRole('img', { name: 'Cover photo' })).toBeVisible()
  // Day 1 (text only) is one page, day 2's five photos make two pages (3 + 2).
  await expect(page.locator('.story__page')).toHaveCount(4)
  await expect(page.locator('.story__page[data-layout="one-two"] figure')).toHaveCount(3)
  await expect(page.locator('.story__page[data-layout="pair"] figure')).toHaveCount(2)
  await expect(page.getByRole('heading', { level: 2, name: 'Day 2' })).toHaveCount(1)
  await expect(page.getByRole('button', { name: 'Save as PDF' })).toBeEnabled(READY)

  const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true })
  expect(pageCount(pdf)).toBe(4)
})

test('a long day note gets its own sheet and the photos still print on their own pages', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api, 'owner', 3)
  server.journal_entries[0].text = 'A very long note. '.repeat(80)
  server.journal_entries.push({ ...server.journal_entries[0], id: 'e2', day_id: 'd2', text: 'Long evora note. '.repeat(80) })
  await blockTiles(page)
  await page.goto(`/trips/${TRIP_ID}/story`)
  await expect(page.getByRole('button', { name: 'Save as PDF' })).toBeEnabled(READY)
  // Cover, day 1 text, day 2 text sheet, day 2 photo sheet.
  await expect(page.locator('.story__page')).toHaveCount(4)
  await expect(page.locator('.story__page[data-layout="one-two"] figure img')).toHaveCount(3)
  const box = await page.locator('.story__page[data-layout="one-two"] .story__slot').first().boundingBox()
  expect(box?.height ?? 0).toBeGreaterThan(50)
  const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true })
  expect(pageCount(pdf)).toBe(4)
})

test('the rail links to the story', async ({ page, api }) => {
  api.signedIn()
  backend(api, 'owner')
  await blockTiles(page)
  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('navigation', { name: 'Trip sections' }).getByRole('link', { name: 'Story' }).click()
  await expect(page).toHaveURL(`/trips/${TRIP_ID}/story`)
  await expect(page.getByRole('heading', { level: 1, name: 'Portugal' })).toBeVisible()
})
