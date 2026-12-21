import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
// Cold dev-server module loads (lazy page chunks) can take longer than the 5 s expect default when workers share the CPU.
const LOAD = 60_000
const NOW = '2026-11-09T10:00:00Z'

const trip = {
  id: TRIP_ID,
  title: 'Iberia',
  start_date: '2026-12-01',
  end_date: '2026-12-04',
  travel_style: 'backpacking',
  vehicle_profile: null,
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
  version: 1,
  created_at: NOW,
  updated_at: NOW,
  role: 'owner',
}

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({
          json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 },
        })
      : route.fulfill({ status: 200, body: '' }),
  )
}

const ME = { id: 'u1', email: 'ada@example.com', display_name: '', home_currency: 'EUR', theme: 'system' }

// Backpacking trip with a stay in Lisbon (PT, 2 nights) and one in A Coruña (ES, 2 nights).
async function setup(page: Page, api: Parameters<Parameters<typeof test>[2]>[0]['api'], now: string = NOW) {
  await page.clock.setFixedTime(now) // default: before the trip, so the Plan view is not replaced by Today
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addPlace('p-lisbon', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-coruna', 'A Coruña', -8.41, 43.37)
  const coruna = server.places.find((p) => p.id === 'p-coruna')
  if (coruna) Object.assign(coruna, { country_code: 'ES', timezone: 'Europe/Madrid' })
  server.addStay('A', TRIP_ID, 0, 'p-lisbon', 2)
  server.addStay('B', TRIP_ID, 1, 'p-coruna', 2)
  server.addDay('d1', TRIP_ID, 0, 'A')
  server.addDay('d2', TRIP_ID, 1, 'A')
  server.addDay('d3', TRIP_ID, 2, 'B')
  server.addDay('d4', TRIP_ID, 3, 'B')
  serveSync(api, server)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
}

test('the itinerary shows a price tier per stay and cheap-transport links on the transfer', async ({ page, api }) => {
  await setup(page, api)
  await page.goto(`/trips/${TRIP_ID}`)
  test.setTimeout(120_000)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  for (const name of ['Lisbon', 'A Coruña']) {
    const stay = sheet.getByRole('group', { name: `Stay ${name}` })
    await expect(stay.getByRole('img', { name: 'Price level: 3 of 4' })).toHaveText('€€€', { timeout: LOAD })
  }

  const transfer = sheet.getByRole('group', { name: 'Transfer from Lisbon to A Coruña' })
  const links = transfer.getByRole('group', { name: 'Cheap transport from Lisbon to A Coruña' })
  await expect(links).toBeVisible({ timeout: LOAD })
  const href = (name: RegExp) => links.getByRole('link', { name }).getAttribute('href')
  // Names are percent-encoded: encodeURIComponent in the path, URLSearchParams (space as +) in the queries.
  expect(await href(/^Rome2rio/)).toBe('https://www.rome2rio.com/map/Lisbon/A%20Coru%C3%B1a')
  const omio = new URL((await href(/^Omio/)) ?? '')
  expect(omio.href).toContain('departure=Lisbon&arrival=A+Coru%C3%B1a&departure_date=2026-12-03')
  expect(omio.searchParams.get('arrival')).toBe('A Coruña')
  const flix = new URL((await href(/^FlixBus/)) ?? '')
  expect(flix.href).toContain('departureCity=Lisbon&arrivalCity=A+Coru%C3%B1a&rideDate=03.12.2026')
  expect(flix.searchParams.get('arrivalCity')).toBe('A Coruña')
  // Google Maps transit uses the stays' coordinates.
  const maps = new URL((await href(/^Google Maps/)) ?? '')
  expect(maps.hostname).toContain('google.com')
  expect(maps.searchParams.get('origin')).toBe('38.72,-9.14')
  expect(maps.searchParams.get('destination')).toBe('43.37,-8.41')
})

test('Essentials shows a card per trip country, the attribution, and works offline', async ({ page, api, context }) => {
  test.setTimeout(120_000)
  await setup(page, api)
  await page.goto(`/trips/${TRIP_ID}`)
  const openEssentials = async () => {
    await page.getByRole('button', { name: 'More', exact: true }).click({ timeout: LOAD })
    await page.getByRole('menuitem', { name: 'Essentials' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Essentials' })).toBeVisible({ timeout: LOAD })
  }
  await openEssentials()

  const cards = page.getByRole('article')
  await expect(cards).toHaveCount(2)
  await expect(cards.nth(0).getByRole('heading', { name: 'Portugal' })).toBeVisible()
  await expect(cards.nth(1).getByRole('heading', { name: 'Spain' })).toBeVisible()
  // Both countries use plugs C and F at 230 V with the general number 112 (bundled table); each card has its own.
  for (const i of [0, 1]) {
    const card = cards.nth(i)
    await expect(card.getByText('C, F', { exact: true })).toBeVisible()
    await expect(card.getByText('230 V', { exact: true })).toBeVisible()
    const emergency = card.getByRole('link', { name: 'Call General 112' })
    await expect(emergency).toHaveCount(1)
    await expect(emergency).toHaveAttribute('href', 'tel:112')
  }
  await expect(cards.nth(0).getByRole('link', { name: /Official travel advice/ })).toHaveAttribute(
    'href',
    /^https:\/\/www\.gov\.uk\/foreign-travel-advice\/portugal/,
  )
  await expect(cards.nth(1).getByRole('link', { name: /Official travel advice/ })).toHaveAttribute(
    'href',
    /^https:\/\/www\.gov\.uk\/foreign-travel-advice\/spain/,
  )
  await expect(page.getByText(/Price levels: World Bank.*data from 20\d\d/)).toBeVisible()
  await expect(page.getByRole('link', { name: /World Bank data source/ })).toBeVisible()

  // The page reads the local store: with the network gone, leaving and re-opening it still renders.
  await context.setOffline(true)
  await page.goBack()
  await openEssentials()
  await expect(page.getByRole('article')).toHaveCount(2)
  await expect(page.getByText(/Price levels: World Bank/)).toBeVisible()
})

test('Today shows the essentials card of today\'s country and its link opens the Essentials page', async ({ page, api }) => {
  test.setTimeout(120_000)
  await setup(page, api, '2026-12-01T10:00:00Z') // day 1, in the Lisbon stay
  await page.goto(`/trips/${TRIP_ID}`)
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}/today$`), { timeout: LOAD })
  const section = page.locator('[data-today-section="essentials"]')
  await expect(section.getByRole('heading', { name: 'Essentials' })).toBeVisible({ timeout: LOAD })
  // Only today's country: Portugal, not the Spanish stay of later days.
  await expect(section.getByRole('heading', { name: 'Portugal' })).toBeVisible()
  await expect(section.getByText('Spain')).toHaveCount(0)
  await expect(section.getByRole('link', { name: 'Call General 112' })).toHaveAttribute('href', 'tel:112')

  await section.getByRole('link', { name: 'All essentials' }).click()
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}/essentials$`))
  await expect(page.getByRole('heading', { level: 1, name: 'Essentials' })).toBeVisible({ timeout: LOAD })
  await expect(page.getByRole('article')).toHaveCount(2)
})

test('the budget page shows each stay\'s price level, with a home country how it compares and without one a link to Settings', async ({ page, api }) => {
  test.setTimeout(120_000)
  await setup(page, api)
  api.mock('GET', '/api/auth/me', { body: { ...ME, locale: 'en', home_country: 'DE' } })
  await page.goto(`/trips/${TRIP_ID}/budget`)
  const prices = page.getByRole('region', { name: 'Price level' })
  await expect(prices).toBeVisible({ timeout: LOAD })
  const lisbon = prices.getByRole('listitem').filter({ hasText: 'Lisbon' })
  await expect(lisbon.getByRole('img', { name: 'Price level: 3 of 4' })).toHaveText('€€€')
  await expect(lisbon).toContainText('2 nights')
  await expect(lisbon.getByText(/^Prices here are about \d+% of home$/)).toBeVisible()
  await expect(prices.getByRole('listitem').filter({ hasText: 'A Coruña' }).getByText(/^Prices here are about \d+% of home$/)).toBeVisible()
  await expect(prices.getByRole('link', { name: 'Set your home country' })).toHaveCount(0)
})

test('without a home country the budget price level offers a link to Settings and no comparison', async ({ page, api }) => {
  test.setTimeout(120_000)
  await setup(page, api)
  api.mock('GET', '/api/auth/me', { body: { ...ME, locale: 'en', home_country: null } })
  await page.goto(`/trips/${TRIP_ID}/budget`)
  const prices = page.getByRole('region', { name: 'Price level' })
  await expect(prices.getByRole('img', { name: 'Price level: 3 of 4' })).toHaveCount(2, { timeout: LOAD })
  await expect(prices.getByText(/of home$/)).toHaveCount(0)
  await prices.getByRole('link', { name: 'Set your home country' }).click()
  await expect(page).toHaveURL(/\/settings$/)
})


test('every card row fits at 360 and 320 px in all four languages: numbers stay whole, other rows stay beside their label', async ({
  page,
  api,
}) => {
  test.setTimeout(240_000) // seven page loads
  await page.clock.setFixedTime(NOW)
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  const stays: [string, string, string, number][] = [
    ['p-mon', 'Monrovia', 'LR', -10.8],
    ['p-dil', 'Dili', 'TL', 125.57],
    ['p-bra', 'Brazzaville', 'CG', 15.28],
    ['p-yao', 'Yaounde', 'CM', 11.5],
  ]
  stays.forEach(([id, name, country, lon], i) => {
    server.addPlace(id, name, lon, 1)
    const place = server.places.find((p) => p.id === id)
    if (place) Object.assign(place, { country_code: country })
    server.addStay(`S${i}`, TRIP_ID, i, id, 1)
    server.addDay(`d${i}`, TRIP_ID, i, `S${i}`)
  })
  serveSync(api, server)
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))

  // 320 px is the narrowest phone: there even the longest number cannot sit beside its label.
  for (const [locale, width] of [['en', 360], ['de', 360], ['es', 360], ['fr', 360], ['de', 320], ['es', 320], ['fr', 320]] as const) {
    await page.setViewportSize({ width, height: 740 })
    api.mock('GET', '/api/auth/me', { body: { ...ME, locale } })
    await page.goto(`/trips/${TRIP_ID}/essentials`)
    const cards = page.getByRole('article')
    await expect(cards, locale).toHaveCount(4, { timeout: LOAD })
    const fits = await cards.evaluateAll((els) =>
      els.map((card) => {
        const box = card.getBoundingClientRect()
        return {
          overflow: card.scrollWidth > card.clientWidth,
          links: [...card.querySelectorAll('a[href^="tel:"]')].map((a) => {
            // The text itself (not the link box, which has a touch height): one line box means it did not break.
            const range = document.createRange()
            range.selectNodeContents(a)
            const lines = new Set([...range.getClientRects()].map((q) => Math.round(q.top))).size
            const r = a.getBoundingClientRect()
            return { inside: r.left >= box.left && r.right <= box.right, lines }
          }),
          advice: [...card.querySelectorAll('.essentials-card__advice')].map((a) => {
            const r = a.getBoundingClientRect()
            return r.left >= box.left && r.right <= box.right
          }),
          rows: [...card.querySelectorAll('.essentials-card__row:not(.essentials-card__row--emergency)')].map((row) => {
            const dt = row.querySelector('dt')?.getBoundingClientRect()
            const dd = row.querySelector('dd')
            const q = dd?.getBoundingClientRect()
            return {
              beside: !!dt && !!q && q.top < dt.bottom,
              right: !!dd && getComputedStyle(dd).textAlign === 'right',
              inside: !!q && q.right <= box.right,
            }
          }),
        }
      }),
    )
    for (const card of fits) {
      expect(card.overflow, locale).toBe(false)
      expect(card.links.length, locale).toBeGreaterThan(0)
      for (const link of card.links) {
        expect(link.inside, locale).toBe(true)
        expect(link.lines, locale).toBe(1)
      }
      expect(card.advice.length, locale).toBeGreaterThan(0)
      for (const inside of card.advice) expect(inside, `${locale} advice link inside the card`).toBe(true)
      for (const row of card.rows) expect(row, locale).toEqual({ beside: true, right: true, inside: true })
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), locale).toBe(true)
  }
})
