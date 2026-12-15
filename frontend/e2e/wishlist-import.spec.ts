import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'
import { blockTiles, withoutWebGL } from './fixtures/tiles'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const KML = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'lisbon-saved.kml')

const trip = {
  id: TRIP_ID, title: 'Lisbon', start_date: null, end_date: null, travel_style: 'city_trip', vehicle_profile: null,
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null,
  cover_image_url: null,
}

const PREVIEW = [
  { index: 0, name: 'Pasteis de Belem', note: 'Custard tarts', status: 'matched',
    candidate: { place_id: null, name: 'Pasteis de Belem', longitude: -9.2033, latitude: 38.6975, address: null } },
  { index: 1, name: 'Time Out Market', note: null, status: 'matched',
    candidate: { place_id: 'p-market', name: 'Mercado da Ribeira', longitude: -9.146, latitude: 38.707, address: 'Lisbon' } },
  { index: 2, name: 'Secret beach', note: 'Ask locals', status: 'unmatched', candidate: null },
]

function backend(api: Parameters<typeof serveSync>[0]) {
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addPlace('p-market', 'Mercado da Ribeira', -9.146, 38.707)
  server.addPlace('p-beach', 'Praia do Guincho', -9.47, 38.73)
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, {
    body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }],
  })
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', '/api/auth/me', {
    body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' },
  })
  api.mock('GET', '/api/places/search', {
    body: [{
      id: 'p-beach', name: 'Praia do Guincho', longitude: -9.47, latitude: 38.73, address: 'Cascais',
      country_code: 'PT', timezone: 'Europe/Lisbon', category: null,
    }],
  })
  return server
}

test('imports a KML list: deselect one, fix an unmatched row, confirm, items appear', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  await withoutWebGL(page)
  const server = backend(api)
  let uploaded = ''
  api.mock('POST', `/api/trips/${TRIP_ID}/wishlist/import/preview`, {
    respond: (request) => {
      uploaded = request.postData() ?? ''
      return { rows: PREVIEW, place_quota_remaining: 200 }
    },
  })
  let committed: { items: Record<string, unknown>[] } | null = null
  api.mock('POST', `/api/trips/${TRIP_ID}/wishlist/import`, {
    respond: (request) => {
      committed = request.postDataJSON()
      for (const item of committed!.items) {
        let placeId = item.place_id as string | undefined
        if (!placeId) {
          placeId = `p-new-${server.places.length}`
          server.addPlace(placeId, item.name as string, item.longitude as number, item.latitude as number)
        }
        server.wishlist_items.push({
          id: `w-${placeId}`, version: 1, trip_id: TRIP_ID, place_id: placeId, note: item.note ?? null, category: null,
          added_by_user_id: 'u1', position: server.wishlist_items.length, created_at: NOW, updated_at: NOW, deleted_at: null,
        })
      }
      return []
    },
  })

  await page.goto(`/trips/${TRIP_ID}/wishlist`)
  await page.getByRole('button', { name: 'Import from Google Maps' }).click()
  await page.getByTestId('wishlist-import-file').setInputFiles(KML)
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('listitem', { name: 'Secret beach' })).toBeVisible()
  expect(uploaded).toContain('lisbon-saved.kml')
  await expect(dialog.getByRole('button', { name: 'Add 2 places' })).toBeVisible()

  await dialog.getByRole('listitem', { name: 'Time Out Market' }).getByRole('checkbox').uncheck()
  await expect(dialog.getByRole('listitem', { name: 'Secret beach' }).getByRole('checkbox')).toBeDisabled()
  await dialog.getByRole('listitem', { name: 'Secret beach' }).getByRole('button', { name: 'Find' }).click()
  await expect(dialog.getByRole('searchbox')).toHaveValue('Secret beach')
  await dialog.getByRole('button', { name: 'Use Praia do Guincho' }).click()
  await expect(dialog.getByRole('button', { name: 'Add 2 places' })).toBeVisible()
  expect(committed).toBeNull()

  await dialog.getByRole('button', { name: 'Add 2 places' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('.wishlist__name')).toHaveText(['Pasteis de Belem', 'Praia do Guincho'])
  expect(committed!.items).toEqual([
    { name: 'Pasteis de Belem', latitude: 38.6975, longitude: -9.2033, note: 'Custard tarts' },
    { place_id: 'p-beach', note: 'Ask locals' },
  ])
})

test('an oversized file shows the error and uploads nothing', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  await withoutWebGL(page)
  backend(api)
  await page.goto(`/trips/${TRIP_ID}/wishlist`)
  await page.getByRole('button', { name: 'Import from Google Maps' }).click()
  await page.getByTestId('wishlist-import-file').setInputFiles({
    name: 'Saved.csv', mimeType: 'text/csv', buffer: Buffer.alloc(2 * 1024 * 1024 + 1, 'a'),
  })
  await expect(page.getByRole('dialog').getByRole('alert')).toHaveText('This file is too large. The limit is 2 MB.')
})

test('a place_quota answer on confirm shows the daily-limit error and saves nothing', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)
  api.mock('POST', `/api/trips/${TRIP_ID}/wishlist/import/preview`, { body: { rows: PREVIEW, place_quota_remaining: 200 } })
  api.mock('POST', `/api/trips/${TRIP_ID}/wishlist/import`, {
    status: 429, body: { code: 'place_quota', message: 'Daily place quota reached' },
  })
  await page.goto(`/trips/${TRIP_ID}/wishlist`)
  await page.getByRole('button', { name: 'Import from Google Maps' }).click()
  await page.getByTestId('wishlist-import-file').setInputFiles(KML)
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Add 2 places' }).click()
  await expect(dialog.getByRole('alert')).toHaveText('The daily limit of new places is reached. Try again tomorrow.')
  await expect(dialog.getByRole('button', { name: 'Add 2 places' })).toBeVisible()
  expect(server.wishlist_items).toHaveLength(0)
})

test('an unreachable server on upload shows the network error', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await page.route(`**/api/trips/${TRIP_ID}/wishlist/import/preview`, (route) => route.abort('connectionrefused'))
  await page.goto(`/trips/${TRIP_ID}/wishlist`)
  await page.getByRole('button', { name: 'Import from Google Maps' }).click()
  await page.getByTestId('wishlist-import-file').setInputFiles(KML)
  await expect(page.getByRole('dialog').getByRole('alert')).toHaveText(
    'Could not reach the server. Check your connection and try again.',
  )
})

test('an unknown server error on upload shows the generic import error', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  api.mock('POST', `/api/trips/${TRIP_ID}/wishlist/import/preview`, { status: 500, body: { code: 'boom', message: 'x' } })
  await page.goto(`/trips/${TRIP_ID}/wishlist`)
  await page.getByRole('button', { name: 'Import from Google Maps' }).click()
  await page.getByTestId('wishlist-import-file').setInputFiles(KML)
  await expect(page.getByRole('dialog').getByRole('alert')).toHaveText('The import failed. Try again.')
})

test('far and unsure Takeout matches are flagged and unticked, so the import leaves them out', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)
  const rows = [
    { index: 0, name: 'Pasteis de Belem', note: null, status: 'matched', flag: null, distance_km: 2,
      candidate: { place_id: null, name: 'Pasteis de Belem', longitude: -9.2033, latitude: 38.6975, address: 'Lisbon' } },
    { index: 1, name: 'Santa Maria', note: null, status: 'matched', flag: 'far', distance_km: 640,
      candidate: { place_id: null, name: 'Santa Maria', longitude: 2.17, latitude: 41.39, address: 'Barcelona' } },
    { index: 2, name: 'Cafe Central', note: null, status: 'matched', flag: 'unsure', distance_km: 3,
      candidate: { place_id: null, name: 'Central Hotel', longitude: -9.14, latitude: 38.71, address: 'Lisbon' } },
  ]
  api.mock('POST', `/api/trips/${TRIP_ID}/wishlist/import/preview`, { body: { rows, place_quota_remaining: 200 } })
  let committed: { items: Record<string, unknown>[] } | null = null
  api.mock('POST', `/api/trips/${TRIP_ID}/wishlist/import`, {
    respond: (request) => {
      committed = request.postDataJSON()
      return []
    },
  })
  await page.goto(`/trips/${TRIP_ID}/wishlist`)
  await page.getByRole('button', { name: 'Import from Google Maps' }).click()
  await page.getByTestId('wishlist-import-file').setInputFiles(KML)
  const dialog = page.getByRole('dialog')
  const far = dialog.getByRole('listitem', { name: 'Santa Maria' })
  const unsure = dialog.getByRole('listitem', { name: 'Cafe Central' })
  await expect(far.getByText('Far from your trip, 640 km')).toBeVisible()
  await expect(far.getByRole('checkbox')).not.toBeChecked()
  await expect(unsure.getByText('Check this match')).toBeVisible()
  await expect(unsure.getByRole('checkbox')).not.toBeChecked()
  await expect(dialog.getByRole('listitem', { name: 'Pasteis de Belem' }).getByRole('checkbox')).toBeChecked()
  await expect(dialog.getByRole('listitem', { name: 'Pasteis de Belem' }).locator('[data-flag]')).toHaveCount(0)

  await dialog.getByRole('button', { name: 'Add 1 place' }).click()
  await expect(dialog).toHaveCount(0)
  expect(committed!.items).toEqual([{ name: 'Pasteis de Belem', latitude: 38.6975, longitude: -9.2033 }])
  expect(server.wishlist_items).toHaveLength(0)
})

test('a flagged match can still be ticked and is then imported', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  const rows = [
    { index: 0, name: 'Santa Maria', note: null, status: 'matched', flag: 'far', distance_km: 640,
      candidate: { place_id: null, name: 'Santa Maria', longitude: 2.17, latitude: 41.39, address: 'Barcelona' } },
  ]
  api.mock('POST', `/api/trips/${TRIP_ID}/wishlist/import/preview`, { body: { rows, place_quota_remaining: 200 } })
  let committed: { items: Record<string, unknown>[] } | null = null
  api.mock('POST', `/api/trips/${TRIP_ID}/wishlist/import`, {
    respond: (request) => {
      committed = request.postDataJSON()
      return []
    },
  })
  await page.goto(`/trips/${TRIP_ID}/wishlist`)
  await page.getByRole('button', { name: 'Import from Google Maps' }).click()
  await page.getByTestId('wishlist-import-file').setInputFiles(KML)
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('button', { name: /^Add/ })).toBeDisabled()
  await dialog.getByRole('listitem', { name: 'Santa Maria' }).getByRole('checkbox').check()
  await dialog.getByRole('button', { name: 'Add 1 place' }).click()
  await expect(dialog).toHaveCount(0)
  expect(committed!.items).toEqual([{ name: 'Santa Maria', latitude: 41.39, longitude: 2.17 }])
})
