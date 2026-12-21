import { expect, test } from './fixtures/api'
import { blockTiles } from './fixtures/tiles'

// Runs against the production build served by `vite preview` (project "pwa"). The share page
// /shared/<token> carries its secret in the URL, so every response that serves the app shell for it must
// send Referrer-Policy: no-referrer: nginx does on a direct load (modelled by the preview server), the
// service worker (src/sw-shell.ts) when it serves the cached shell.

const TOKEN = 'tok_AbC-123'
const shared = {
  trip: { title: 'Lofoten', start_date: '2027-06-01', end_date: '2027-06-02', travel_style: 'road_trip' },
  days: [
    {
      position: 0,
      title: 'Reine',
      stops: [
        { id: 's1', position: 0, kind: 'sight', planned_arrival: '10:00:00', planned_departure: null, duration_minutes: 90, place: { name: 'Reine', longitude: 13.09, latitude: 67.93 } },
      ],
    },
  ],
  legs: [],
}

test('/shared/<token> renders from the service-worker shell with no-referrer on every load', async ({ page, api }) => {
  await blockTiles(page)
  api.signedIn()
  api.mock('GET', `/api/shared/${TOKEN}`, { body: shared })

  // First visit: served by the preview server, which models the nginx Referrer-Policy map.
  const first = await page.goto(`/shared/${TOKEN}`)
  expect(first?.headers()['referrer-policy']).toBe('no-referrer')
  await expect(page.getByRole('heading', { name: 'Lofoten' })).toBeVisible()

  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.reload()
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)

  // Second visit: the page is under the worker and the navigation is answered from its precached shell.
  const second = await page.goto(`/shared/${TOKEN}`)
  expect(second?.fromServiceWorker()).toBe(true)
  expect(second?.headers()['referrer-policy']).toBe('no-referrer')
  await expect(page.getByRole('heading', { name: 'Lofoten' })).toBeVisible()
  await expect(page.getByText('Reine').first()).toBeVisible()
})

test('other pages keep the default Referrer-Policy', async ({ page, api }) => {
  api.signedIn()
  const response = await page.goto('/')
  expect(response?.headers()['referrer-policy']).toBe('strict-origin-when-cross-origin')
})
