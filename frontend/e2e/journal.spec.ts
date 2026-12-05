import type { Page } from '@playwright/test'
import { type ApiMock, expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: null, end_date: null, travel_style: 'road_trip',
  vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW,
}
// A 1x1 PNG, served for every thumbnail and full-size photo.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64')

function photo(id: string, over: Record<string, unknown> = {}) {
  return { id, day_id: 'd1', uploader_user_id: 'u1', width: 1, height: 1, taken_at: null, caption: null, content_type: 'image/png', created_at: NOW, ...over }
}

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 } })
      : route.fulfill({ status: 200, body: '' }),
  )
}

function backend(api: ApiMock, page: Page, role: 'owner' | 'viewer', photos: Record<string, unknown>[]) {
  const server = new FakeSyncServer({ trip: { ...trip, role }, role })
  server.addDay('d1', TRIP_ID, 0)
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', '/api/auth/me', { body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' } })
  api.mock('GET', `/api/trips/${TRIP_ID}/days/d1/photos`, { respond: () => photos })
  return { server, page }
}

async function servePhotoFiles(page: Page) {
  await page.route(/\/api\/trips\/[^/]+\/photos\/[^/]+\/(thumb|file)$/, (route) =>
    route.fulfill({ status: 200, contentType: 'image/png', body: PNG }),
  )
}

test('writes a note, uploads photos, and browses them in the viewer', async ({ page, api }) => {
  api.signedIn()
  const photos: Record<string, unknown>[] = []
  const { server } = backend(api, page, 'owner', photos)
  await blockTiles(page)
  await servePhotoFiles(page)
  let uploads = 0
  await page.route(`**/api/trips/${TRIP_ID}/days/d1/photos`, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    uploads += 1
    if (uploads === 1) return route.fulfill({ status: 413, json: { code: 'too_large', message: 'big' } })
    photos.push(photo(`p${uploads}`, { caption: uploads === 2 ? 'Sunrise' : null }))
    return route.fulfill({ status: 201, json: photos[photos.length - 1] })
  })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Day 1', exact: true }).click()
  await page.getByRole('button', { name: 'More for this day' }).click()

  const note = page.getByLabel('Your note for this day')
  await note.fill('Best sunrise of the trip')
  await expect(page.getByText('Saved on this device')).toBeVisible()
  await expect.poll(() => server.journal_entries.map((e) => e.text)).toEqual(['Best sunrise of the trip'])

  const input = page.getByTestId('journal-photo-input')
  await input.setInputFiles({ name: 'huge.png', mimeType: 'image/png', buffer: PNG })
  await expect(page.getByRole('alert')).toContainText('huge.png is too large (15 MB at most).')
  await page.getByRole('button', { name: 'Dismiss' }).click()

  await input.setInputFiles([
    { name: 'a.png', mimeType: 'image/png', buffer: PNG },
    { name: 'b.png', mimeType: 'image/png', buffer: PNG },
  ])
  await expect(page.getByRole('button', { name: /Open photo/ })).toHaveCount(2)

  await page.getByRole('button', { name: 'Open photo 1' }).click()
  const viewer = page.getByRole('dialog', { name: 'Photo viewer' })
  await expect(viewer.getByText('1 of 2')).toBeVisible()
  await page.keyboard.press('ArrowRight')
  await expect(viewer.getByText('2 of 2')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(viewer).toBeHidden()
})

test('a viewer reads the journal but cannot write or upload', async ({ page, api }) => {
  api.signedIn()
  const { server } = backend(api, page, 'viewer', [photo('p1', { uploader_user_id: 'u2', caption: 'Dinner' })])
  server.journal_entries.push({ id: 'e1', version: 1, day_id: 'd1', author_user_id: 'u2', text: 'Great food', created_at: NOW, updated_at: NOW, deleted_at: null })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, {
    body: [
      { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'viewer' },
      { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'owner' },
    ],
  })
  await blockTiles(page)
  await servePhotoFiles(page)

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Day 1', exact: true }).click()
  await page.getByRole('button', { name: 'More for this day' }).click()
  await expect(page.getByText('Great food')).toBeVisible()
  await expect(page.locator('.journal__author', { hasText: 'Bo' })).toBeVisible()
  await expect(page.getByLabel('Your note for this day')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Add photos' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Open photo 1' }).click()
  const viewer = page.getByRole('dialog', { name: 'Photo viewer' })
  await expect(viewer.getByText('Dinner')).toBeVisible()
  await expect(viewer.getByRole('button', { name: 'Delete photo' })).toHaveCount(0)
})
