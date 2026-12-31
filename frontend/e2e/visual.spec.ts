/**
 * Visual regression: one screenshot per main page, at phone and desktop size (the `visual-phone`
 * and `visual-desktop` projects), plus dark mode for login and the trip list. Run with
 * `pnpm e2e:visual` (Docker); re-generate baselines deliberately with `pnpm e2e:visual:update`.
 * APIs are mocked with fixed ids and a fixed clock; the MapLibre canvas is hidden via fixtures/visual.css.
 */
import { fileURLToPath } from 'node:url'
import type { Page } from '@playwright/test'
import { type ApiMock, expect, test } from './fixtures/api'
import { sheetClipping } from './fixtures/overflow'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const STYLE = fileURLToPath(new URL('./fixtures/visual.css', import.meta.url))
const FIXED_TIME = new Date('2026-11-09T10:00:00Z')
const NOW = '2026-11-09T10:00:00Z'
const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TRIP_ID = '22222222-2222-4222-8222-222222222222'

const trip = {
  id: TRIP_ID,
  title: 'Portugal',
  start_date: '2027-05-03',
  end_date: '2027-05-09',
  travel_style: 'road_trip',
  vehicle_profile: 'camper',
  max_drive_minutes_per_day: 300,
  ev_range_km: null,
  daily_budget_minor: 6000,
  daily_budget_currency: 'EUR',
  cover_image_url: null,
  version: 1,
  created_at: NOW,
  updated_at: NOW,
  role: 'owner',
}
const otherTrip = {
  ...trip,
  id: OTHER_TRIP_ID,
  title: 'Interrail Balkans',
  travel_style: 'backpacking',
  vehicle_profile: 'foot',
  start_date: '2027-07-12',
  end_date: '2027-07-30',
  daily_budget_minor: 4000,
  role: 'editor',
}

const me = { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' }
const unauthorized = { status: 401, body: { code: 'unauthorized', message: 'Not signed in' } }

const TILEJSON = {
  tilejson: '3.0.0',
  tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'],
  minzoom: 0,
  maxzoom: 14,
}

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(FIXED_TIME)
  // No network: tile hosts answer with an empty TileJSON / empty tiles.
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: TILEJSON })
      : route.fulfill({ status: 200, body: '' }),
  )
})

/** Waits for fonts, then compares the page against the baseline `name` (map canvas hidden). */
async function shot(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready)
  await expect(page).toHaveScreenshot(`${name}.png`, { stylePath: STYLE })
}

/** No horizontal overflow: the page and every shown trip container fit the viewport width. */
async function expectNoOverflow(page: Page) {
  const bad = await page.evaluate(() => {
    const vw = document.documentElement.clientWidth
    const out: string[] = []
    if (document.documentElement.scrollWidth > vw) out.push('document')
    for (const el of document.querySelectorAll('.trip-page__header, .glass-sheet')) {
      const r = el.getBoundingClientRect()
      if (el.scrollWidth > el.clientWidth) out.push(`${el.className} scrollWidth`)
      if (r.left < 0 || r.right > vw + 0.5) out.push(`${el.className} outside viewport`)
    }
    // The floating AI buttons must not cover the header's overflow menu button or its title.
    const more = document.querySelector('.trip-page__header .trip-overflow__trigger')?.getBoundingClientRect()
    for (const btn of document.querySelectorAll('.sparkle-button, .planner-button')) {
      const b = btn.getBoundingClientRect()
      if (more && more.right > b.left && more.left < b.right && more.bottom > b.top && more.top < b.bottom)
        out.push('AI button covers the overflow menu button')
    }
    // Neither floating button (assistant, planner) may cover the header's title, meta or menu row.
    const hit = (a: DOMRect, b: DOMRect) => a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom
    for (const btn of document.querySelectorAll('.sparkle-button, .planner-button')) {
      const b = btn.getBoundingClientRect()
      for (const part of document.querySelectorAll('.trip-page__header > *')) {
        // The phone title bar: its boxes count (the ellipsized title's text runs on, clipped, under the button).
        if (part.classList.contains('trip-page__titlebar')) {
          for (const child of part.children) {
            if (hit(child.getBoundingClientRect(), b)) out.push(`${btn.className} covers ${child.className || child.tagName}`)
          }
          continue
        }
        // Measure the text itself, not the block: range rects of the element's contents.
        const range = document.createRange()
        range.selectNodeContents(part)
        for (const r of range.getClientRects()) {
          if (r.width > 0 && hit(r, b)) out.push(`${btn.className} covers ${part.className || part.tagName}`)
        }
      }
    }
    // The floating buttons clear the whole header bar box (not only its title and menu button).
    const header = document.querySelector('.trip-page__header')?.getBoundingClientRect()
    if (header) {
      for (const btn of document.querySelectorAll('.sparkle-button, .planner-button')) {
        if (hit(header, btn.getBoundingClientRect())) out.push(`${btn.className} overlaps the header bar box`)
      }
    }
    // Phone tab bar: inside the viewport, clear of the sheet and of the floating buttons.
    const bar = document.querySelector('.tab-bar')?.getBoundingClientRect()
    if (bar) {
      if (bar.left < 0 || bar.right > vw + 0.5) out.push('tab bar outside viewport')
      for (const el of document.querySelectorAll('.glass-sheet, .sparkle-button, .planner-button')) {
        if (hit(bar, el.getBoundingClientRect())) out.push(`tab bar covers ${el.className}`)
      }
    }
    return out
  })
  // .glass-sheet is overflow:hidden, so the checks above never see content clipped inside it.
  expect([...bad, ...(await sheetClipping(page))]).toEqual([])
}

function tripServer(role = 'owner', title = trip.title) {
  const server = new FakeSyncServer({ trip: { ...trip, title }, role })
  server.addDay('d1', TRIP_ID, 0)
  server.addDay('d2', TRIP_ID, 1)
  server.addPlace('p-lisbon', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-sintra', 'Sintra', -9.38, 38.8)
  server.addPlace('p-porto', 'Porto', -8.61, 41.15)
  server.addPlace('p-faro', 'Faro', -7.93, 37.02)
  server.addStop('s1', 'd1', 0, 'p-lisbon')
  server.addStop('s2', 'd1', 1, 'p-sintra')
  server.addStop('s3', 'd1', 2, 'p-porto', { kind: 'sleep' })
  server.addStop('s4', 'd2', 0, 'p-faro')
  return server
}

function aiConfig(api: ApiMock, status: 'valid' | 'not_set') {
  api.mock('GET', '/api/ai-settings', {
    body: {
      active_provider: status === 'valid' ? 'anthropic' : null,
      providers: [{ provider: 'anthropic', status, hint: null, base_url: null, model: null }],
    },
  })
}

async function openTrip(page: Page, api: ApiMock, feasibility: unknown[] = [], role = 'owner', title = trip.title, locale = 'en') {
  api.signedIn()
  if (locale !== 'en') api.mock('GET', '/api/auth/me', { body: { ...me, locale } })
  serveSync(api, tripServer(role, title))
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: feasibility })
  await page.goto(`/trips/${TRIP_ID}`)
  await expect(page.getByRole('img', { name: 'Lisbon' })).toBeVisible()
  await expectTripControls(page, locale)
}

const TRIP_CONTROLS = {
  en: { more: 'More', allTrips: 'All trips', expandPanel: 'Expand panel' },
  de: { more: 'Mehr', allTrips: 'Alle Reisen', expandPanel: 'Bereich erweitern' },
  fr: { more: 'Plus', allTrips: 'Tous les voyages', expandPanel: 'Agrandir le panneau' },
}

/**
 * The header controls must be on screen before any trip shot: a lost 44px button is below the pixel
 * tolerance of a 1280x800 shot, so presence is asserted explicitly (rumbo-3aq.25).
 */
async function expectTripControls(page: Page, locale: string) {
  const labels = TRIP_CONTROLS[locale as keyof typeof TRIP_CONTROLS]
  await expect(page.getByRole('button', { name: labels.more, exact: true })).toBeVisible()
  const phone = (page.viewportSize()?.width ?? 1280) < 768
  if (phone) await expect(page.getByRole('link', { name: labels.allTrips, exact: true })).toBeVisible()
  else await expect(page.getByRole('button', { name: labels.expandPanel, exact: true })).toBeVisible()
}

test.describe('login', () => {
  for (const scheme of ['light', 'dark'] as const) {
    test.describe(scheme, () => {
      test.use({ colorScheme: scheme })

      test(`login (${scheme})`, async ({ page, api }) => {
        api.mock('GET', '/api/auth/me', unauthorized)
        api.mock('GET', '/api/auth/config', { body: { dev_login: false } })
        await page.goto('/login')
        await expect(page.getByRole('heading', { level: 1, name: 'Sign in to Rumbo' })).toBeVisible()
        await shot(page, `login-${scheme}`)
      })
    })
  }

  test('login with dev button', async ({ page, api }) => {
    api.mock('GET', '/api/auth/me', unauthorized)
    api.mock('GET', '/api/auth/config', { body: { dev_login: true } })
    await page.goto('/login')
    await expect(page.getByRole('button', { name: 'Sign in instantly (dev)' })).toBeVisible()
    await shot(page, 'login-dev')
  })
})

test.describe('trip list', () => {
  for (const scheme of ['light', 'dark'] as const) {
    test.describe(scheme, () => {
      test.use({ colorScheme: scheme })

      test(`trip list empty (${scheme})`, async ({ page, api }) => {
        api.signedIn()
        await page.goto('/')
        await expect(page.getByRole('heading', { level: 1, name: 'Find your course.' })).toBeVisible()
        // The card comes after the local trips load: without this wait a baseline of the loading state keeps matching.
        await expect(page.getByText('No trips yet')).toBeVisible()
        await shot(page, `trips-empty-${scheme}`)
      })

      test(`trip list with trips (${scheme})`, async ({ page, api }) => {
        api.signedIn()
        const server = tripServer()
        server.trips.push({ deleted_at: null, ...otherTrip })
        server.memberships.push({ trip_id: OTHER_TRIP_ID, role: 'editor' })
        serveSync(api, server)
        await page.goto('/')
        await expect(page.getByText('Interrail Balkans')).toBeVisible()
        await expect(page.getByText('Portugal')).toBeVisible()
        await shot(page, `trips-list-${scheme}`)
      })
    })
  }
})

test.describe('trip', () => {
  test('trip detail with map and day view', async ({ page, api }) => {
    // AI configured: both floating buttons (assistant, planner) show and must clear the header.
    aiConfig(api, 'valid')
    api.mock('GET', `/api/trips/${TRIP_ID}/planner-runs`, { body: [] })
    api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [] })
    await openTrip(page, api)
    await expect(page.getByRole('button', { name: 'Draft an itinerary' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Ask the assistant' })).toBeVisible()
    const sheet = page.getByRole('region', { name: 'Day plan' })
    await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
    await expect(sheet.getByRole('list', { name: 'Timeline of Day 1' }).locator('.stop-row')).toHaveCount(3)
    await expectNoOverflow(page)
    await shot(page, 'trip-detail')
  })

  test('trip detail with the export menu open (phone)', async ({ page, api }, info) => {
    test.skip(info.project.name !== 'visual-phone', 'phone layout only')
    await openTrip(page, api)
    await page.getByRole('button', { name: 'More' }).click()
    await expect(page.getByRole('menu', { name: 'Trip actions' })).toBeVisible()
    await expectNoOverflow(page)
    // The open panel lies inside the viewport with a side margin and nothing draws over its items.
    const bad = await page.evaluate(() => {
      const vw = document.documentElement.clientWidth
      const panel = document.querySelector('.trip-overflow__panel:not([hidden])')
      if (!panel) return ['no open panel']
      const r = panel.getBoundingClientRect()
      const out: string[] = []
      if (r.left < 8 || r.right > vw - 8) out.push(`panel outside viewport: ${r.left}..${r.right} of ${vw}`)
      for (const item of panel.querySelectorAll('[role="menuitem"]')) {
        const b = item.getBoundingClientRect()
        const top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)
        if (b.bottom <= r.bottom && b.top >= r.top && !panel.contains(top)) out.push(`covered: ${item.textContent}`)
      }
      return out
    })
    expect(bad).toEqual([])
    await shot(page, 'trip-detail-export-menu')
  })

  for (const role of ['owner', 'editor']) {
    test(`floating buttons clear the header at phone widths (${role}, long title)`, async ({ page, api }, info) => {
      test.skip(info.project.name !== 'visual-phone', 'phone layout only')
      aiConfig(api, 'valid')
      api.mock('GET', `/api/trips/${TRIP_ID}/planner-runs`, { body: [] })
      api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [] })
      await openTrip(page, api, [], role, 'Grand autumn road trip along the Portuguese coast and beyond')
      await expect(page.getByRole('button', { name: 'Draft an itinerary' })).toBeVisible()
      for (const width of [360, 390, 430, 440, 450, 460, 467]) {
        await page.setViewportSize({ width, height: 844 })
        await expectNoOverflow(page)
      }
    })
  }

  test('without AI buttons the header reaches the right inset (viewer, no AI)', async ({ page, api }, info) => {
    test.skip(info.project.name !== 'visual-phone', 'phone layout only')
    aiConfig(api, 'not_set')
    api.mock('GET', `/api/trips/${TRIP_ID}/planner-runs`, { body: [] })
    await openTrip(page, api, [], 'viewer')
    await expect(page.locator('.sparkle-button, .planner-button')).toHaveCount(0)
    const gap = await page.evaluate(() => {
      const root = document.querySelector('.trip-page')!
      const pad = parseFloat(getComputedStyle(root).paddingRight)
      const header = document.querySelector('.trip-page__header')!.getBoundingClientRect()
      return Math.abs(root.getBoundingClientRect().right - pad - header.right)
    })
    // Full width: no reserved room for floating buttons, only the page's own right padding.
    expect(gap).toBeLessThan(1)
  })

  test('day planning with route warnings', async ({ page, api }) => {
    await openTrip(page, api, [
      { severity: 'warning', day_id: 'd1', stop_id: null, code: 'day_overfull', message: 'Day 1 has more than fits in a day.' },
      { severity: 'warning', day_id: 'd1', stop_id: 's3', code: 'drive_time_exceeded', message: 'Driving to Porto takes longer than your daily limit.' },
    ])
    const sheet = page.getByRole('region', { name: 'Day plan' })
    await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
    // Phone only: the desktop side panel has no resize handle and is always full.
    const handle = sheet.getByRole('button', { name: 'Resize sheet' })
    if (await handle.count()) await handle.press('ArrowUp')
    await expect(sheet).toHaveAttribute('data-snap', 'full')
    await expect(sheet.getByRole('button', { name: /Warning: Day 1 has more/ })).toBeVisible()
    await expectNoOverflow(page)
    await shot(page, 'day-planning-warnings')
  })

  test('chat sheet open', async ({ page, api }) => {
    api.signedIn()
    serveSync(api, tripServer())
    api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
    aiConfig(api, 'valid')
    const session = { id: 'sess-1', trip_id: TRIP_ID, title: null, created_at: NOW, last_message_at: NOW }
    api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [] })
    api.mock('POST', `/api/trips/${TRIP_ID}/chat-sessions`, { status: 201, body: session })
    api.mock('GET', '/api/chat-messages/m1/preview', {
      body: {
        mode: 'drive',
        op_indexes: [0],
        unsimulated_op_indexes: [],
        days: [],
        added_stops: [],
        removed_stops: [],
        moved_stops: [],
      },
    })
    const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    await page.route('**/api/chat-sessions/sess-1/messages', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body:
          sse('text', { delta: 'Faro has a lovely old town and is an easy drive from Lisbon.' }) +
          sse('proposal', {
            message_id: 'm1',
            summary: 'Add Faro to day 1',
            ops: [{ op: 'add_stop', label: 'Add Faro' }],
            status: 'pending',
          }) +
          sse('done', { message_id: 'm1', limit_reached: false }),
      }),
    )
    await page.goto(`/trips/${TRIP_ID}`)
    await page.getByRole('button', { name: 'Ask the assistant' }).click()
    const chat = page.getByRole('region', { name: 'Assistant' })
    await chat.getByRole('textbox', { name: 'Message' }).fill('Should I add Faro?')
    await chat.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(chat.getByRole('group', { name: 'Proposed changes' })).toBeVisible()
    await expectNoOverflow(page)
    await shot(page, 'chat-sheet')
  })

  test('chat sheet empty with starters and context chip', async ({ page, api }) => {
    api.signedIn()
    serveSync(api, tripServer())
    api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
    aiConfig(api, 'valid')
    api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [] })
    await page.goto(`/trips/${TRIP_ID}`)
    // An open day gives the chat its context chip.
    const plan = page.getByRole('region', { name: 'Day plan' })
    await plan.getByRole('button', { name: 'Day 1', exact: true }).click()
    await expect(plan.getByRole('list', { name: 'Timeline of Day 1' })).toBeVisible()
    await page.getByRole('button', { name: 'Ask the assistant' }).click()
    const chat = page.getByRole('region', { name: 'Assistant' })
    await expect(chat.getByRole('group', { name: 'Suggestions' })).toBeVisible()
    await expect(chat.getByRole('group', { name: 'Asking about Day 1' })).toBeVisible()
    await expectNoOverflow(page)
    await shot(page, 'chat-sheet-empty')
  })

  test('draft review', async ({ page, api }) => {
    api.signedIn()
    serveSync(api, tripServer())
    api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
    aiConfig(api, 'valid')
    const proposal = {
      days: [
        {
          title: 'Lisbon to Porto',
          notes: null,
          stops: [
            { name: 'Porto', place_id: 'p-porto', unresolved: false, longitude: -8.61, latitude: 41.15, kind: 'sight', duration_minutes: 90, reason: 'Ribeira waterfront' },
            { name: 'Aveiro', place_id: null, unresolved: false, longitude: -8.65, latitude: 40.64, kind: 'sight', duration_minutes: 60, reason: 'Canals' },
          ],
        },
      ],
      assumptions: ['Camper, no night driving'],
      issues: [{ severity: 'warning', code: 'drive_time_exceeded', message: 'Long drive on day 1', day_index: 0, stop_index: null }],
    }
    api.mock('GET', `/api/trips/${TRIP_ID}/planner-runs`, {
      body: [
        {
          id: 'run-1', trip_id: TRIP_ID, kind: 'draft', status: 'proposed', prompt: 'Lisbon to Porto by camper, 3 days, low budget', proposal,
          model: 'm', error: null, applied_days: [], created_by_user_id: null, created_at: NOW, updated_at: NOW,
        },
      ],
    })
    await page.goto(`/trips/${TRIP_ID}`)
    await page.getByRole('button', { name: 'Draft an itinerary' }).click()
    const sheet = page.getByRole('region', { name: 'AI draft' })
    await expect(sheet.getByRole('button', { name: 'Apply all' })).toBeVisible()
    await expectNoOverflow(page)
    await shot(page, 'draft-review')
  })
})

// Document vault: the list with one document expiring soon (the clock is pinned in beforeEach) and the add sheet.
test.describe('documents', () => {
  const documents = [
    { id: 'doc-passport', kind: 'passport', title: 'Passport Ada', expires_on: '2026-11-25', trip_id: null, content_type: 'image/png', size: 2048, created_at: NOW },
    { id: 'doc-insurance', kind: 'insurance', title: 'Travel insurance', expires_on: '2027-08-01', trip_id: TRIP_ID, content_type: 'application/pdf', size: 40960, created_at: NOW },
  ]

  test('documents list with an expiring document', async ({ page, api }) => {
    api.signedIn()
    api.mock('GET', '/api/documents', { body: documents })
    await page.goto('/documents')
    await expect(page.getByRole('heading', { level: 1, name: 'Documents' })).toBeVisible()
    await expect(page.getByRole('listitem').filter({ hasText: 'Passport Ada' })).toBeVisible()
    await expect(page.getByText('Expires in 16 days')).toBeVisible()
    await expectNoOverflow(page)
    await shot(page, 'documents')
  })

  test('documents add sheet', async ({ page, api }) => {
    api.signedIn()
    api.mock('GET', '/api/documents', { body: documents })
    await page.goto('/documents')
    await page.getByRole('button', { name: 'Add document' }).click()
    await expect(page.getByRole('dialog', { name: 'Add document' })).toBeVisible()
    await expectNoOverflow(page)
    await shot(page, 'documents-add-sheet')
  })
})

test.describe('settings', () => {
  test('settings', async ({ page, api }) => {
    api.signedIn()
    api.mock('GET', '/api/auth/me', { body: me })
    await page.goto('/settings')
    await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
    await expect(page.getByLabel('Name')).toHaveValue('Ada')
    await shot(page, 'settings')
  })

  test('ai settings', async ({ page, api }) => {
    api.signedIn()
    api.mock('GET', '/api/ai-settings', {
      body: {
        active_provider: 'anthropic',
        providers: [
          { provider: 'anthropic', status: 'valid', hint: 'sk-ant-…a1b2', base_url: null, model: 'claude-opus-5-5' },
          { provider: 'openai_compatible', status: 'not_set', hint: null, base_url: null, model: null },
          { provider: 'gemini', status: 'not_set', hint: null, base_url: null, model: null },
        ],
      },
    })
    api.mock('GET', '/api/ai-settings/usage', {
      body: {
        days: 30,
        by_feature: [{ feature: 'planner', calls: 4, input_tokens: 12000, output_tokens: 3400, cache_read_tokens: 0 }],
        totals: { calls: 4, input_tokens: 12000, output_tokens: 3400, cache_read_tokens: 0 },
      },
    })
    await page.goto('/settings/ai')
    await expect(page.getByRole('heading', { level: 1, name: 'AI settings' })).toBeVisible()
    await expect(page.getByText('sk-ant-…a1b2')).toBeVisible()
    await shot(page, 'ai-settings')
  })
})

// German baselines (locale from the user's setting): home with trips and the trip page.
test.describe('German', () => {
  test('home with trips (de)', async ({ page, api }) => {
    api.signedIn()
    api.mock('GET', '/api/auth/me', { body: { ...me, locale: 'de' } })
    const server = tripServer()
    server.trips.push({ deleted_at: null, ...otherTrip })
    server.memberships.push({ trip_id: OTHER_TRIP_ID, role: 'editor' })
    serveSync(api, server)
    await page.goto('/')
    await expect(page.getByRole('heading', { level: 1, name: 'Finde deinen Kurs.' })).toBeVisible()
    await expect(page.getByText('Interrail Balkans')).toBeVisible()
    await shot(page, 'de-home')
  })

  test('trip detail with map and day view (de)', async ({ page, api }) => {
    await openTrip(page, api, [], 'owner', trip.title, 'de')
    const sheet = page.getByRole('region', { name: 'Tagesplan' })
    await sheet.getByRole('button', { name: 'Tag 1', exact: true }).click()
    await expect(sheet.getByRole('list', { name: 'Ablauf von Tag 1' }).locator('.stop-row')).toHaveCount(3)
    await expectNoOverflow(page)
    await shot(page, 'de-trip-detail')
  })
})

// French baselines (phone only: French labels are the longest, the phone width is where they break).
// The layout itself is asserted by phone-language-layout.spec.ts; these catch visual regressions.
// Baselines come from the Playwright Docker image (`pnpm e2e:visual:update`).
test.describe('French (phone)', () => {
  test.beforeEach(({}, info) => {
    test.skip(info.project.name !== 'visual-phone', 'phone layout only')
  })

  function frTrip(api: ApiMock) {
    api.signedIn()
    api.mock('GET', '/api/auth/me', { body: { ...me, locale: 'fr' } })
    const server = tripServer()
    server.addBooking('b1', TRIP_ID, { type: 'accommodation', provider: 'Hôtel Soleil', starts_at: '2027-05-04T14:00:00Z', ends_at: '2027-05-06T10:00:00Z' })
    server.addBooking('b2', TRIP_ID, { type: 'flight', provider: 'TAP Air Portugal', starts_at: '2027-05-03T07:00:00Z', ends_at: '2027-05-03T09:30:00Z' })
    server.expenses.push({
      id: 'x1', version: 1, trip_id: TRIP_ID, day_id: 'd1', booking_id: null, paid_by_user_id: 'u1',
      category: 'food', amount_minor: 3200, currency: 'EUR', amount_trip_minor: 3200, fx_rate: '1',
      spent_on: '2027-05-03', note: 'Déjeuner', split_method: 'none', shares: [],
      created_at: NOW, updated_at: NOW, deleted_at: null,
    })
    serveSync(api, server)
    api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
    api.mock('GET', `/api/trips/${TRIP_ID}/members`, { body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' }] })
    api.mock('GET', `/api/trips/${TRIP_ID}/invites`, { body: [] })
  }

  test('home with trips (fr)', async ({ page, api }) => {
    api.signedIn()
    api.mock('GET', '/api/auth/me', { body: { ...me, locale: 'fr' } })
    const server = tripServer()
    server.trips.push({ deleted_at: null, ...otherTrip })
    server.memberships.push({ trip_id: OTHER_TRIP_ID, role: 'editor' })
    serveSync(api, server)
    await page.goto('/')
    await expect(page.getByText('Interrail Balkans')).toBeVisible()
    await shot(page, 'fr-home')
  })

  test('trip detail with map and day view (fr)', async ({ page, api }) => {
    await openTrip(page, api, [], 'owner', trip.title, 'fr')
    const sheet = page.getByRole('region', { name: 'Plan du jour' })
    await sheet.getByRole('button', { name: 'Jour 1', exact: true }).click()
    await expect(sheet.getByRole('list', { name: 'Chronologie du jour 1' }).locator('.stop-row')).toHaveCount(3)
    await expectNoOverflow(page)
    await shot(page, 'fr-trip-detail')
  })

  test('budget (fr)', async ({ page, api }) => {
    frTrip(api)
    await page.goto(`/trips/${TRIP_ID}/budget`)
    await expect(page.getByText('Déjeuner')).toBeVisible()
    await shot(page, 'fr-budget')
  })

  test('bookings (fr)', async ({ page, api }) => {
    frTrip(api)
    await page.goto(`/trips/${TRIP_ID}/bookings`)
    await expect(page.getByText('Hôtel Soleil')).toBeVisible()
    await shot(page, 'fr-bookings')
  })

  test('settings (fr)', async ({ page, api }) => {
    api.signedIn()
    api.mock('GET', '/api/auth/me', { body: { ...me, locale: 'fr' } })
    await page.goto('/settings')
    await expect(page.getByRole('heading', { level: 1, name: 'Réglages' })).toBeVisible()
    await shot(page, 'fr-settings')
  })
})

// Trip story as a photobook: the cover and a day page with a photo layout (sheets, not the whole scroll).
test.describe('story', () => {
  const svg = (a: string, b: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs><rect width="300" height="200" fill="url(#g)"/><circle cx="210" cy="70" r="30" fill="#fff" opacity=".6"/></svg>`
  const COLORS: Record<string, [string, string]> = { w1: ['#0b6e8f', '#9fd3e6'], w2: ['#ff6b4a', '#ffd2a8'], w3: ['#2e7d5b', '#cde9d6'] }

  test('story cover and day page', async ({ page, api }) => {
    api.signedIn()
    serveSync(api, tripServer())
    api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
    const photo = (id: string, caption: string, n: number) => ({
      id, day_id: 'd1', uploader_user_id: 'u1', width: 3, height: 2, taken_at: null, caption, content_type: 'image/svg+xml', created_at: `2026-11-09T10:00:0${n}Z`,
    })
    api.mock('GET', `/api/trips/${TRIP_ID}/days/d1/photos`, { body: [photo('w1', 'Lisbon rooftops', 1), photo('w2', 'Sintra at dusk', 2), photo('w3', 'Road to Porto', 3)] })
    api.mock('GET', `/api/trips/${TRIP_ID}/days/d2/photos`, { body: [] })
    await page.route(/\/api\/trips\/[^/]+\/photos\/(w\d)\/(thumb|file)$/, (route) => {
      const [a, b] = COLORS[/photos\/(w\d)\//.exec(route.request().url())?.[1] ?? 'w1']
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: svg(a, b) })
    })
    await page.goto(`/trips/${TRIP_ID}/story`)
    await expect(page.getByRole('img', { name: 'Cover photo' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Save as PDF' })).toBeEnabled()
    await page.evaluate(() => document.fonts.ready)
    await expect(page.locator('.story__cover')).toHaveScreenshot('story-cover.png', { stylePath: STYLE })
    await expect(page.locator('.story__page[data-layout="one-two"]')).toHaveScreenshot('story-day-page.png', { stylePath: STYLE })
  })
})

// Today (on-trip screen): the clock sits inside the trip dates, so the trip opens on Today. Lisbon zone pinned for the times.
test.describe('today', () => {
  test.use({ timezoneId: 'Europe/Lisbon' })

  function todayServer() {
    const server = tripServer()
    server.addStay('st1', TRIP_ID, 0, 'p-sintra', 2)
    for (const d of server.days) d.stay_id = 'st1'
    server.addBooking('b-hotel', TRIP_ID, {
      type: 'accommodation', provider: 'Hotel Sol', starts_at: '2027-05-03T14:00:00Z', ends_at: '2027-05-05T10:00:00Z',
      details: { check_in_time: '15:00' },
    })
    server.addBooking('b-train', TRIP_ID, {
      type: 'train', provider: 'CP', starts_at: '2027-05-04T14:30:00Z', ends_at: '2027-05-04T16:10:00Z',
      start_place_id: 'p-lisbon', end_place_id: 'p-porto', details: { service_number: 'IC 521' },
    })
    server.addLodging('l1', TRIP_ID, 'p-sintra', { booking_id: 'b-hotel' })
    for (const d of server.days) d.lodging_id = 'l1'
    return server
  }

  test('today view during the trip', async ({ page, api }) => {
    api.signedIn()
    serveSync(api, todayServer())
    api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
    api.mock('GET', '/api/documents', { body: [] })
    await page.clock.setFixedTime('2027-05-04T08:00:00Z') // Lisbon 09:00, day 2
    await page.goto(`/trips/${TRIP_ID}`)
    await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}/today$`))
    await expect(page.getByRole('heading', { name: /Day 2/ })).toBeVisible()
    await expect(page.getByRole('list', { name: "Today's stops" }).getByRole('listitem')).toHaveCount(1)
    await expect(page.getByRole('region', { name: "Tonight's lodging" })).toContainText('Sintra')
    await expect(page.getByRole('list', { name: "Today's bookings" })).toContainText('Lisbon')
    await expect(page.getByText(/^Sunrise .* · Sunset .*$/)).toBeVisible()
    await expectNoOverflow(page)
    await shot(page, 'today')
  })

  test('today view before the trip starts', async ({ page, api }) => {
    api.signedIn()
    serveSync(api, todayServer())
    api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
    api.mock('GET', '/api/documents', { body: [] })
    await page.clock.setFixedTime('2027-04-20T10:00:00Z')
    await page.goto(`/trips/${TRIP_ID}/today`)
    await expect(page.getByText(/starts in 13 days/)).toBeVisible()
    await expectNoOverflow(page)
    await shot(page, 'today-pre-trip')
  })
})
