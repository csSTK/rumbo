import type { BrowserContext } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

// Built app + service worker. /api is never cached by the worker, so the tickets of a trip
// marked offline must come from the device (IndexedDB).

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const HOST = 'https://tiles.openfreemap.org'
const trip = {
  id: TRIP_ID,
  title: 'Portugal',
  start_date: null,
  end_date: null,
  travel_style: 'road_trip',
  vehicle_profile: 'car',
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
}
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF')
const LAYER = Buffer.from([0x1a, 0x09, 0x0a, 0x05, 0x77, 0x61, 0x74, 0x65, 0x72, 0x78, 0x02])
const TILE = Buffer.concat(Array.from({ length: 40 }, () => LAYER))

async function fakeTileHost(context: BrowserContext) {
  await context.route(`${HOST}/**`, (route) => {
    const url = route.request().url()
    const headers = { 'access-control-allow-origin': '*' }
    if (url === `${HOST}/planet`) {
      return route.fulfill({
        json: { tilejson: '3.0.0', tiles: [`${HOST}/planet/test/{z}/{x}/{y}.pbf`], minzoom: 0, maxzoom: 14 },
        headers,
      })
    }
    return route.fulfill({ status: 200, body: TILE, contentType: 'application/x-protobuf', headers })
  })
}

test('tickets of a trip marked offline open offline: image inline, PDF from a blob URL; removing the map removes them', async ({
  page,
  context,
  api,
}) => {
  api.signedIn()
  await fakeTileHost(context)
  // The web image's Content-Security-Policy has no blob: in connect-src (the app never fetches a
  // blob URL), so the test reads a ticket's bytes from the Blob the page created, not by fetching it.
  await page.addInitScript(() => {
    const blobs = new Map<string, Blob>()
    const create = URL.createObjectURL.bind(URL)
    URL.createObjectURL = (object: Blob | MediaSource) => {
      const url = create(object)
      if (object instanceof Blob) blobs.set(url, object)
      return url
    }
    ;(window as unknown as { __blobText: (url: string) => Promise<string> }).__blobText = (url) => blobs.get(url)!.text()
  })
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-s2', 'Sintra', -9.38, 38.8)
  server.addStop('s1', 'd1', 0, 'p-s1')
  server.addStop('s2', 'd1', 1, 'p-s2')
  server.addBooking('b-img', TRIP_ID, { type: 'activity', provider: 'Kayak tour', has_attachment: true })
  server.addBooking('b-pdf', TRIP_ID, { type: 'train', provider: 'CP Comboios', has_attachment: true })
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  let offline = false
  const attachmentRequests: string[] = []
  await page.route('**/api/**', async (route) => {
    if (offline) return route.abort('internetdisconnected')
    const url = route.request().url()
    if (url.endsWith('/attachment')) {
      attachmentRequests.push(url)
      return url.includes('/b-img/')
        ? route.fulfill({ contentType: 'image/png', body: PNG })
        : route.fulfill({ contentType: 'application/pdf', body: PDF })
    }
    return route.fallback()
  })

  await page.goto('/')
  await expect(page.getByRole('link', { name: /Portugal/ })).toBeVisible()
  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.reload()
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
  await page.getByRole('link', { name: /Portugal/ }).click()

  // Marking the trip offline downloads the map and the two tickets (control is in the overflow menu).
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('button', { name: 'Make available offline' }).click()
  // The corridor download (~116 tiles) can run long under CI load: wait explicitly for it.
  await expect(page.getByText(/Available offline/)).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText('2 tickets')).toBeVisible({ timeout: 20_000 })
  expect(attachmentRequests).toHaveLength(2)

  // Offline cold start straight onto a booking: no request reaches /api.
  offline = true
  await context.setOffline(true)
  const before = attachmentRequests.length
  await page.goto(`/trips/${TRIP_ID}/bookings/b-img`)
  await expect(page.getByText("You're offline")).toBeVisible()
  const image = page.getByRole('img', { name: 'Ticket' })
  await expect(image).toBeVisible()
  await expect(image).toHaveAttribute('src', /^blob:/)
  expect(await image.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true)

  await page.goto(`/trips/${TRIP_ID}/bookings/b-pdf`)
  const link = page.getByRole('link', { name: 'Open ticket' })
  await expect(link).toHaveAttribute('href', /^blob:/)
  const bytes = await link.evaluate(async (a: HTMLAnchorElement) =>
    (await (window as unknown as { __blobText: (url: string) => Promise<string> }).__blobText(a.href)).slice(0, 5),
  )
  expect(bytes).toBe('%PDF-')
  expect(attachmentRequests.length).toBe(before)

  // Back to the trip (still offline): removing the offline map removes the tickets as well.
  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'More' }).click()
  await page.getByRole('button', { name: 'Remove offline map' }).click()
  // The removal can run long under CI load: wait explicitly for it.
  await expect(page.getByRole('button', { name: 'Make available offline' })).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText('2 tickets')).toHaveCount(0, { timeout: 30_000 })
  // The ticket copies are deleted after the label disappears: wait for the store to be empty.
  await expect
    .poll(
      () =>
        page.evaluate(
          () =>
            new Promise<number>((resolve) => {
              const dbs = indexedDB.databases ? indexedDB.databases() : Promise.resolve([])
              void dbs.then((list) => {
                const info = list.find((d) => d.name && d.name !== 'rumbo-tile-index')
                if (!info?.name) return resolve(-1)
                const open = indexedDB.open(info.name)
                open.onsuccess = () => {
                  const db = open.result
                  if (!db.objectStoreNames.contains('attachments')) {
                    db.close()
                    return resolve(-1)
                  }
                  const req = db.transaction('attachments').objectStore('attachments').count()
                  req.onsuccess = () => {
                    db.close()
                    resolve(req.result)
                  }
                }
              })
            }),
        ),
      { timeout: 30_000 },
    )
    .toBe(0)
  await page.goto(`/trips/${TRIP_ID}/bookings/b-img`)
  await expect(page.getByText(/not stored on this device/)).toBeVisible()
})
