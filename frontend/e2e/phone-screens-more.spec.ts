import type { Page } from '@playwright/test'
import { type ApiMock, expect, test } from './fixtures/api'
import { appRendered, blockTiles, boxSettled, line, scrollIdle, scrollInfo, touch, type Point } from './fixtures/phone'
import { pinClock } from './fixtures/clock'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'


const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const me = { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' }

const tripRow = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
  id, title, start_date: null, end_date: null, travel_style: 'city_trip', vehicle_profile: null,
  max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null, daily_budget_currency: null,
  cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner', ...extra,
})

const swipeUp = (page: Page, from: Point, distance = 400) => touch(page, [line(from, { x: from.x, y: from.y - distance }, 15)])

/** Swipes the page up until it stops moving. */
async function scrollPageToEnd(page: Page) {
  let last = -1
  for (let i = 0; i < 60; i++) {
    await swipeUp(page, { x: 195, y: 520 })
    await scrollIdle(page)
    const y = await page.evaluate(() => scrollY)
    if (y === last) break
    last = y
  }
}

const noOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth)

/** The lowest text leaf inside `root` (viewport coordinates). */
const lowestText = (page: Page, root: string) =>
  page.evaluate((sel) => {
    let bottom = 0
    for (const el of document.querySelectorAll(`${sel} *`)) {
      if (el.children.length === 0 && (el.textContent ?? '').trim() !== '' && el.getBoundingClientRect().height > 0) {
        bottom = Math.max(bottom, el.getBoundingClientRect().bottom)
      }
    }
    return bottom
  }, root)

function baseMocks(api: ApiMock) {
  api.signedIn()
  api.mock('GET', '/api/auth/me', { body: me })
}

function tripBackend(api: ApiMock, trip: Record<string, unknown>, fill?: (s: FakeSyncServer) => void) {
  const server = new FakeSyncServer({ trip: trip as never, role: 'owner' })
  fill?.(server)
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }] })
  api.mock('GET', `/api/trips/${TRIP_ID}/invites`, { body: [] })
  return server
}

test.describe('phone screens, second pass', () => {
  test('home: a long trip list scrolls to the end without horizontal overflow', async ({ page, api }) => {
    baseMocks(api)
    const server = new FakeSyncServer({ trip: tripRow(TRIP_ID, 'Trip 0'), role: 'owner' })
    for (let i = 1; i < 25; i++) {
      const id = `${i.toString(16).padStart(8, '0')}-1111-4111-8111-111111111111`
      server.trips.push({ ...tripRow(id, `A long trip title number ${i} to Lisbon and beyond`), deleted_at: null } as never)
      server.memberships.push({ trip_id: id, role: 'owner' })
    }
    serveSync(api, server)
    await page.goto('/')
    await expect(page.getByText('Trip 0')).toBeVisible()
    await scrollPageToEnd(page)
    expect(await noOverflow(page)).toBeLessThanOrEqual(390)
    const bottom = await lowestText(page, '#root')
    expect(bottom).toBeLessThanOrEqual(await page.evaluate(() => innerHeight))
  })

  for (const path of ['/settings', '/settings/ai', '/documents', '/inbox']) {
    test(`${path}: no horizontal overflow and the end of the page is reachable`, async ({ page, api }) => {
      baseMocks(api)
      api.mock('GET', '/api/documents', { body: [] })
      api.mock('GET', '/api/ai-settings/usage', { body: { days: 30, by_feature: [], totals: { calls: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 } } })
      await page.route('**/api/inbox**', (r) => r.fulfill({ json: [] }))
      await page.goto(path)
      await appRendered(page)
      await scrollPageToEnd(page)
      expect(await noOverflow(page)).toBeLessThanOrEqual(390)
      expect(await lowestText(page, '#root')).toBeLessThanOrEqual(await page.evaluate(() => innerHeight))
    })
  }

  // The narrowest supported phone with the longest labels and large token counts.
  for (const locale of ['de', 'en', 'es', 'fr']) {
    test(`/settings/ai usage table fits a 320 px screen (${locale})`, async ({ page, api }) => {
      await page.setViewportSize({ width: 320, height: 640 })
      api.signedIn()
      api.mock('GET', '/api/auth/me', { body: { ...me, locale } })
      api.mock('GET', '/api/ai-settings', { body: { active_provider: null, providers: [], web_search_enabled: false, web_search_supported: false } })
      const counts = { calls: 12345, input_tokens: 123456789, output_tokens: 98765432, cache_read_tokens: 0, web_searches: 1234 }
      const features = ['draft', 'repair', 'feasibility_text', 'extraction', 'chat', 'reflow', 'hints', 'import', 'packing']
      api.mock('GET', '/api/ai-settings/usage', {
        body: { days: 30, by_feature: features.map((feature) => ({ feature, ...counts })), totals: counts },
      })
      await page.goto('/settings/ai')
      const table = page.getByRole('table')
      await expect(table).toBeVisible()
      await expect(page.locator('html')).toHaveAttribute('lang', locale)
      const layout = await table.evaluate((el) => {
        const card = el.parentElement!
        const style = getComputedStyle(card)
        const right = card.getBoundingClientRect().right - parseFloat(style.paddingRight)
        const text = (cell: Element) => {
          const range = document.createRange()
          range.selectNodeContents(cell)
          return range.getBoundingClientRect()
        }
        const gaps: number[] = []
        for (const row of el.querySelectorAll('tr')) {
          const cells = [...row.children].map(text)
          for (let i = 1; i < cells.length; i++) gaps.push(cells[i].left - cells[i - 1].right)
        }
        return { overflow: el.getBoundingClientRect().right - right, minGap: Math.min(...gaps), page: document.documentElement.scrollWidth }
      })
      expect(layout.overflow, 'the table stays inside the card').toBeLessThanOrEqual(0.5)
      expect(layout.minGap, 'numbers and headers do not run together').toBeGreaterThanOrEqual(6)
      expect(layout.page).toBeLessThanOrEqual(320)
    })
  }

  test('notifications: a long list scrolls inside the sheet and the sheet stays within the screen', async ({ page, api }) => {
    baseMocks(api)
    const items = Array.from({ length: 30 }, (_, i) => ({
      id: `n${i}`, kind: 'settle_up', trip_id: 't1', payload: { trip: `Italy ${i}`, url: '/settings' }, read_at: null,
      created_at: '2026-11-12T08:00:00Z',
    }))
    api.mock('GET', '/api/notifications', { body: { items, unread_count: 30, has_more: false } })
    serveSync(api, new FakeSyncServer({ trip: tripRow(TRIP_ID, 'Trip 0'), role: 'owner' }))
    await page.goto('/')
    await page.getByRole('button', { name: /Notifications/ }).click()
    const dialog = page.getByRole('dialog', { name: 'Notifications' })
    await expect(dialog).toBeVisible()
    const box = await boxSettled(dialog) // entrance animation done
    expect(box.y + box.height).toBeLessThanOrEqual(664)
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(390)
    const first = dialog.getByRole('button', { name: /Time to settle up/ }).first()
    expect((await scrollInfo(first))?.max, 'the list overflows the sheet').toBeGreaterThan(100)
    await swipeUp(page, { x: 195, y: box.y + box.height - 40 }, 300)
    await expect.poll(async () => (await scrollInfo(first))?.top ?? -1, { message: 'the list scrolled' }).toBeGreaterThan(50)
  })

  test('Today with real content: no overflow, ends above the viewport bottom', async ({ page, api }) => {
    baseMocks(api)
    await blockTiles(page)
    const trip = tripRow(TRIP_ID, 'Portugal', { start_date: '2027-07-12', end_date: '2027-07-14', travel_style: 'road_trip', vehicle_profile: 'car' })
    tripBackend(api, trip, (s) => {
      s.addDay('d1', TRIP_ID, 0)
      s.addDay('d2', TRIP_ID, 1)
      s.addPlace('p0', 'Lisbon', -9.14, 38.72)
      s.addPlace('p1', 'Sintra', -9.38, 38.8)
      s.addStay('st1', TRIP_ID, 0, 'p1', 2)
      for (const d of s.days) d.stay_id = 'st1'
      for (let i = 0; i < 8; i++) s.addStop(`s${i}`, 'd2', i, i % 2 ? 'p1' : 'p0', { planned_arrival: `${(9 + i).toString().padStart(2, '0')}:00:00` })
      for (let i = 0; i < 5; i++) s.addBooking(`b${i}`, TRIP_ID, { type: 'accommodation', provider: `Hotel ${i}`, starts_at: '2027-07-13T14:00:00Z', ends_at: '2027-07-15T10:00:00Z' })
    })
    api.mock('POST', `/api/trips/${TRIP_ID}/legs/recompute`, { body: [] })
    api.mock('GET', `/api/trips/${TRIP_ID}/days/d2/schedule`, { status: 404, body: { code: 'not_found', message: 'x' } })
    await page.clock.setFixedTime('2027-07-13T08:00:00Z')
    await page.goto(`/trips/${TRIP_ID}`)
    await expect(page).toHaveURL(/\/today$/)
    await expect(page.getByRole('list', { name: "Today's stops" }).getByRole('listitem')).toHaveCount(8)
    await scrollPageToEnd(page)
    expect(await noOverflow(page)).toBeLessThanOrEqual(390)
    expect(await lowestText(page, '#root')).toBeLessThanOrEqual(await page.evaluate(() => innerHeight))
    // Today has no map by design: nothing to gesture on.
    await expect(page.locator('.maplibregl-canvas')).toHaveCount(0)
  })

  test('Explore nearby on a city trip: results scroll by touch in the full sheet', async ({ page, api }) => {
    baseMocks(api)
    await blockTiles(page)
    tripBackend(api, tripRow(TRIP_ID, 'Lisbon weekend'), (s) => {
      s.addDay('d1', TRIP_ID, 0)
      s.addPlace('p-s1', 'Alfama', -9.13, 38.71)
      s.addStop('s1', 'd1', 0, 'p-s1')
      for (let i = 0; i < 20; i++) s.addPlace(`poi${i}`, `Museum ${i}`, -9.15 + i * 0.001, 38.74)
    })
    await page.route('**/api/places/nearby*', (route) =>
      route.fulfill({
        json: Array.from({ length: 20 }, (_, i) => ({
          id: `poi${i}`, name: `Museum ${i}`, longitude: -9.15 + i * 0.001, latitude: 38.74, address: null,
          country_code: 'PT', timezone: 'Europe/Lisbon', category: 'museum', opening_hours: null, details: {},
        })),
      }),
    )
    await page.goto(`/trips/${TRIP_ID}`)
    const sheet = page.getByRole('region', { name: 'Day plan' })
    await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
    await sheet.getByRole('button', { name: 'Museums' }).click()
    const first = sheet.getByRole('button', { name: 'Add Museum 0 as stop' })
    await expect(first).toBeVisible()
    expect(await sheet.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    expect((await scrollInfo(first))?.max, 'the results overflow the sheet').toBeGreaterThan(100)
    const box = await boxSettled(sheet)
    await swipeUp(page, { x: 195, y: box.y + box.height - 60 }, 250)
    await expect.poll(async () => (await scrollInfo(first))?.top ?? -1, { message: 'results scrolled' }).toBeGreaterThan(0)
  })

  test('AI chat sheet: opens, the composer sits inside the screen and messages scroll', async ({ page, api }) => {
    baseMocks(api)
    await blockTiles(page)
    tripBackend(api, tripRow(TRIP_ID, 'Portugal', { travel_style: 'road_trip', vehicle_profile: 'car' }), (s) => {
      s.addDay('d1', TRIP_ID, 0)
      s.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
      s.addStop('s1', 'd1', 0, 'p-s1')
    })
    api.mock('GET', '/api/ai-settings', {
      body: { active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid', hint: null, base_url: null, model: null }] },
    })
    api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, {
      body: [{ id: 'sess-1', trip_id: TRIP_ID, title: null, created_at: NOW, last_message_at: NOW }],
    })
    api.mock('GET', '/api/chat-sessions/sess-1/messages', {
      body: Array.from({ length: 30 }, (_, i) => ({
        id: `m${i}`, role: i % 2 ? 'assistant' : 'user', content: [{ type: 'text', text: `Message number ${i}, a fairly long line so that it wraps on a phone screen.` }],
        proposal: null, proposal_status: null, created_at: NOW,
      })),
    })
    await page.goto(`/trips/${TRIP_ID}`)
    await page.getByRole('button', { name: 'Ask the assistant' }).click()
    const chat = page.getByRole('region', { name: 'Assistant' })
    await expect(chat).toBeVisible()
    const input = (await chat.getByRole('textbox', { name: 'Message' }).boundingBox())!
    expect(input.y + input.height, 'composer bottom inside the screen').toBeLessThanOrEqual(664)
    const send = (await chat.getByRole('button', { name: 'Send' }).boundingBox())!
    expect(send.x + send.width).toBeLessThanOrEqual(390)
    const message = chat.locator('.chat__message').first()
    await expect(message).toBeVisible()
    const before = await scrollInfo(message)
    expect(before?.max, '30 messages overflow the sheet').toBeGreaterThan(100)
    // The latest messages are in view on open, so drag the content down to reach earlier ones (up if not yet at the end).
    // The messages scroll inside their own region (the composer is a fixed row below it): swipe within that region.
    const area = await boxSettled(chat.locator('.chat__scroll'))
    const mid = area.y + area.height / 2
    const reach = area.height / 2 - 20
    if (before!.top >= before!.max - 1) await touch(page, [line({ x: 195, y: mid - reach }, { x: 195, y: mid + reach }, 15)])
    else await swipeUp(page, { x: 195, y: mid + reach }, reach * 2)
    await expect.poll(async () => (await scrollInfo(message))?.top ?? -1, { message: 'messages scrolled' }).not.toBe(before!.top)
    expect(await noOverflow(page)).toBeLessThanOrEqual(390)
  })

  test('story page: no horizontal overflow and the end is reachable', async ({ page, api }) => {
    baseMocks(api)
    await blockTiles(page)
    const trip = tripRow(TRIP_ID, 'Portugal', { start_date: '2027-06-01', end_date: '2027-06-03', travel_style: 'road_trip', vehicle_profile: 'car' })
    tripBackend(api, trip, (s) => {
      for (const [i, d] of ['d1', 'd2', 'd3'].entries()) s.addDay(d, TRIP_ID, i)
      s.addPlace('p1', 'Lisbon', -9.14, 38.72)
      s.addStop('s1', 'd1', 0, 'p1')
    })
    for (const d of ['d1', 'd2', 'd3']) api.mock('GET', `/api/trips/${TRIP_ID}/days/${d}/photos`, { body: [] })
    await page.goto(`/trips/${TRIP_ID}/story`)
    await expect(page.getByRole('heading', { level: 1, name: 'Portugal' })).toBeVisible()
    await scrollPageToEnd(page)
    expect(await noOverflow(page)).toBeLessThanOrEqual(390)
    expect(await lowestText(page, '#root')).toBeLessThanOrEqual(await page.evaluate(() => innerHeight))
  })

  test('transit plan on a city-trip leg: loaded plan fits the phone width', async ({ page, api }) => {
    await pinClock(page, NOW) // before the trip (2026-11-25), so the trip page opens the plan
    baseMocks(api)
    await blockTiles(page)
    api.mock('GET', '/api/auth/config', { body: { dev_login: false, transit_plans: true, transit_sources_url: 'https://transitous.org/sources' } })
    api.mock('GET', `/api/trips/${TRIP_ID}/transit`, {
      body: {
        status: 'ok', departure: '2026-11-25T09:05:00+00:00', arrival: '2026-11-25T09:40:00+00:00', duration_s: 2100, transfers: 0,
        sources_url: 'https://transitous.org/sources',
        parts: [
          { mode: 'walk', from_name: 'Alfama', to_name: 'Rua da Alfandega', departure: '2026-11-25T09:05:00+00:00', arrival: '2026-11-25T09:10:00+00:00', duration_s: 300, distance_m: 380 },
          { mode: 'transit', from_name: 'Rua da Alfandega', to_name: 'Belem', departure: '2026-11-25T09:12:00+00:00', arrival: '2026-11-25T09:40:00+00:00', duration_s: 1680, line_short_name: '15E', line_name: null, transit_mode: 'tram', headsign: 'Alges' },
        ],
      },
    })
    tripBackend(api, tripRow(TRIP_ID, 'Lisbon weekend', { start_date: '2026-11-25', end_date: '2026-11-25' }), (s) => {
      s.addDay('d1', TRIP_ID, 0)
      s.addPlace('p-s1', 'Alfama', -9.13, 38.71)
      s.addPlace('p-s2', 'Belem', -9.2, 38.69)
      s.addStop('s1', 'd1', 0, 'p-s1')
      s.addStop('s2', 'd1', 1, 'p-s2')
    })
    await page.goto(`/trips/${TRIP_ID}?overview=true`)
    const sheet = page.getByRole('region', { name: 'Day plan' })
    await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
    await sheet.getByRole('button', { name: 'Transit plan to Belem' }).click()
    await sheet.getByRole('button', { name: 'Load plan' }).click()
    await expect(sheet.getByTestId('transit-summary')).toBeVisible()
    expect(await sheet.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    for (const part of await sheet.getByTestId('transit-part').all()) {
      const b = (await part.boundingBox())!
      expect(b.x + b.width).toBeLessThanOrEqual(390)
    }
  })

  test('polls in the day view: options fit the sheet width', async ({ page, api }) => {
    baseMocks(api)
    await blockTiles(page)
    tripBackend(api, tripRow(TRIP_ID, 'Portugal', { travel_style: 'road_trip', vehicle_profile: 'car' }), (s) => {
      s.addDay('d1', TRIP_ID, 0)
      s.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
      s.addStop('s1', 'd1', 0, 'p-s1')
    })
    const options = Array.from({ length: 6 }, (_, i) => ({
      id: `o${i}`, place: { id: `pl${i}`, name: `Camping with a rather long name number ${i}`, longitude: -9.2 + i * 0.01, latitude: 38.76, country_code: 'PT' }, votes: i,
    }))
    api.mock('GET', `/api/trips/${TRIP_ID}/polls`, {
      body: [{ id: 'poll1', trip_id: TRIP_ID, day_id: 'd1', question: 'Where do we sleep tonight, all things considered?', status: 'open', created_by_user_id: null, created_at: NOW, options, total_votes: 15, my_vote_option_id: null }],
    })
    await page.goto(`/trips/${TRIP_ID}`)
    const sheet = page.getByRole('region', { name: 'Day plan' })
    await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
    await sheet.getByRole('button', { name: 'More for this day' }).click()
    const option = sheet.getByRole('button', { name: /Camping with a rather long name number 5/ })
    await expect(option).toBeVisible()
    expect(await sheet.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    const b = (await option.boundingBox())!
    expect(b.x + b.width).toBeLessThanOrEqual(390)
  })

  test('share-link sheet: fits the phone, link can be created, no overflow', async ({ page, api }) => {
    baseMocks(api)
    await blockTiles(page)
    tripBackend(api, tripRow(TRIP_ID, 'Portugal'), (s) => s.addDay('d1', TRIP_ID, 0))
    let active = false
    api.mock('GET', `/api/trips/${TRIP_ID}/share-link`, { respond: () => ({ active, created_at: active ? NOW : null }) })
    api.mock('POST', `/api/trips/${TRIP_ID}/share-link`, {
      status: 201,
      respond: () => {
        active = true
        return { token: 'tok_AbC-123', created_at: NOW }
      },
    })
    await page.goto(`/trips/${TRIP_ID}?overview=true`)
    await page.getByRole('button', { name: 'More', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Share' }).click()
    const dialog = page.getByRole('dialog', { name: 'Share this trip' })
    const box = await boxSettled(dialog)
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(390)
    expect(box.y + box.height).toBeLessThanOrEqual(664)
    await dialog.getByRole('button', { name: 'Create link' }).click()
    await expect(dialog.getByLabel('Share link')).toHaveValue(/\/shared\/tok_AbC-123$/)
    expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    for (const button of await dialog.getByRole('button').all()) {
      const b = (await button.boundingBox())!
      expect(b.x + b.width, 'button inside the sheet width').toBeLessThanOrEqual(390)
    }
    expect(await noOverflow(page)).toBeLessThanOrEqual(390)
  })
})
