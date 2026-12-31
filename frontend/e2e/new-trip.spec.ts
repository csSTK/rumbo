import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TILEJSON = {
  tilejson: '3.0.0',
  tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'],
  minzoom: 0,
  maxzoom: 14,
}

const seedTrip = {
  id: '22222222-2222-4222-8222-222222222222',
  title: 'Seed',
  start_date: null,
  end_date: null,
  travel_style: 'road_trip',
  vehicle_profile: null,
  max_drive_minutes_per_day: null,
  ev_range_km: null,
  daily_budget_minor: null,
  daily_budget_currency: null,
  cover_image_url: null,
}

async function setup(page: import('@playwright/test').Page, api: Parameters<Parameters<typeof test>[2]>[0]['api']) {
  api.signedIn()
  const server = new FakeSyncServer({ trip: seedTrip })
  server.trips = []
  server.memberships = []
  server.addPlace('p-porto', 'Porto', -8.61, 41.15)
  server.addPlace('p-lis', 'Lisbon', -9.14, 38.72)
  serveSync(api, server)
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: TILEJSON })
      : route.fulfill({ status: 200, body: '' }),
  )
  await page.route(/\/api\/trips\/[0-9a-f-]{36}\/feasibility$/, (route) => route.fulfill({ json: [] }))
  await page.route('**/api/places/search*', (route) => {
    const lisbon = new URL(route.request().url()).searchParams.get('q')?.startsWith('Lis')
    return route.fulfill({
      json: [
        lisbon
          ? { id: 'p-lis', name: 'Lisbon', longitude: -9.14, latitude: 38.72, address: 'Lisbon, Portugal', country_code: 'PT', timezone: 'Europe/Lisbon', category: 'city' }
          : { id: 'p-porto', name: 'Porto', longitude: -8.61, latitude: 41.15, address: 'Porto, Portugal', country_code: 'PT', timezone: 'Europe/Lisbon', category: 'city' },
      ],
    })
  })
  return server
}

test('Where to?: pick a place, it is pinned and becomes the trip title and first stop', async ({ page, api }) => {
  const server = await setup(page, api)
  await page.goto('/')
  await page.getByRole('button', { name: 'Plan a new trip' }).click()
  const dialog = page.getByRole('dialog', { name: 'Where to?' })
  await dialog.getByRole('searchbox', { name: 'Where to?' }).fill('Por')
  await dialog.getByRole('button', { name: /Porto/ }).click()
  await expect(page.getByRole('img', { name: 'Porto' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Create trip' }).click()

  await expect(page.getByRole('heading', { level: 1, name: 'Porto' })).toBeVisible()
  await expect.poll(() => server.pushes.flat().map((c) => c.table)).toEqual(
    expect.arrayContaining(['trips', 'days', 'stops']),
  )
})

test('city trip: destination shown, N empty days, no stop, destination editable and clearable', async ({ page, api }) => {
  const server = await setup(page, api)
  await page.goto('/')
  await page.getByRole('button', { name: 'Plan a new trip' }).click()
  const dialog = page.getByRole('dialog', { name: 'Where to?' })
  await dialog.getByRole('radio', { name: 'City trip' }).check()
  await dialog.getByRole('searchbox', { name: 'Where to?' }).fill('Por')
  await dialog.getByRole('button', { name: /Porto/ }).click()
  await expect(dialog.getByText("We'll plan inside Porto.")).toBeVisible()
  await dialog.getByLabel('From').fill('2027-06-01')
  await dialog.getByLabel('To', { exact: true }).fill('2027-06-03')
  await dialog.getByRole('button', { name: 'Create trip' }).click()

  // A new trip opens Quick setup; close it to reach the trip.
  const quick = page.getByRole('dialog', { name: 'Quick setup' })
  await expect(quick).toBeVisible()
  await quick.getByRole('button', { name: 'Done' }).click()
  await expect(quick).toBeHidden()
  await expect(page.getByRole('heading', { level: 1, name: 'Porto' })).toBeVisible()
  await expect(page.locator('.trip-page__meta')).toContainText('Porto')
  await expect.poll(() => server.pushes.flat().filter((c) => c.table === 'days').length).toBe(3)
  expect(server.pushes.flat().filter((c) => c.table === 'stops')).toHaveLength(0)
  expect(server.pushes.flat().find((c) => c.table === 'trips')?.data).toMatchObject({ destination_place_id: 'p-porto' })

  await page.getByRole('button', { name: 'Edit trip' }).click()
  const edit = page.getByRole('dialog', { name: 'Edit trip' })
  await expect(edit.getByRole('searchbox', { name: 'Destination' })).toHaveValue('Porto')
  await edit.getByRole('button', { name: 'Clear destination' }).click()
  await edit.getByRole('button', { name: 'Save' }).click()
  await expect(page.locator('.trip-page__meta')).not.toContainText('Porto')
  await expect
    .poll(() => server.pushes.flat().filter((c) => c.table === 'trips').pop()?.data)
    .toMatchObject({ destination_place_id: null })
})

test('Where to?: closes with Escape and creates nothing', async ({ page, api }) => {
  const server = await setup(page, api)
  await page.goto('/')
  await page.getByRole('button', { name: 'Plan a new trip' }).click()
  await expect(page.getByRole('dialog', { name: 'Where to?' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toBeHidden()
  expect(server.pushes).toHaveLength(0)
})

test('desktop: the form is a left panel over a full-bleed map', async ({ page, api }) => {
  await setup(page, api)
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')
  await page.getByRole('button', { name: 'Plan a new trip' }).click()
  const box = await page.getByRole('dialog', { name: 'Where to?' }).boundingBox()
  expect(box!.x).toBeLessThan(64)
  expect(box!.width).toBeGreaterThan(300)
  expect(box!.width).toBeLessThanOrEqual(420)
  const map = await page.locator('.maplibregl-canvas').first().boundingBox()
  expect(map!.width).toBeGreaterThan(1230)
})

test('phone: the form is a bottom sheet', async ({ page, api }) => {
  await setup(page, api)
  await page.setViewportSize({ width: 390, height: 800 })
  await page.goto('/')
  await page.getByRole('button', { name: 'Plan a new trip' }).click()
  const box = await page.getByRole('dialog', { name: 'Where to?' }).boundingBox()
  expect(box!.width).toBeGreaterThan(370)
  expect(box!.y + box!.height).toBeGreaterThan(780)
})

test('created offline, the trip syncs when the connection returns', async ({ page, api, context }) => {
  const server = await setup(page, api)
  await page.goto('/')
  await expect(page.getByText('No trips yet')).toBeVisible()
  await context.setOffline(true)
  await page.getByRole('button', { name: 'Plan a new trip' }).click()
  await page.getByRole('dialog', { name: 'Where to?' }).getByRole('button', { name: 'Create trip' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'New trip' })).toBeVisible()
  expect(server.pushes).toHaveLength(0)
  await context.setOffline(false)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect.poll(() => server.pushes.flat().map((c) => c.table)).toEqual(['trips', 'days'])
})

test('city trip with several cities: stays in order with nights, matching days, title from the cities', async ({ page, api }) => {
  const server = await setup(page, api)
  await page.goto('/')
  await page.getByRole('button', { name: 'Plan a new trip' }).click()
  const dialog = page.getByRole('dialog', { name: 'Where to?' })
  await dialog.getByRole('radio', { name: 'City trip' }).check()
  await dialog.getByRole('searchbox', { name: 'Where to?' }).fill('Lis')
  await dialog.getByRole('button', { name: /Lisbon/ }).click()
  await dialog.getByRole('button', { name: 'Add another city' }).click()
  await dialog.getByRole('searchbox', { name: 'Add another city' }).fill('Por')
  await dialog.getByRole('button', { name: /Porto/ }).click()
  await dialog.getByRole('button', { name: 'More nights in Porto' }).click()
  await dialog.getByLabel('From').fill('2027-06-01')
  await dialog.getByRole('button', { name: 'Create trip' }).click()

  await expect(page.getByRole('heading', { level: 1, name: 'Lisbon & Porto' })).toBeVisible()
  await expect.poll(() => server.pushes.flat().filter((c) => c.table === 'days').length).toBe(3)
  const pushed = server.pushes.flat()
  const stays = pushed.filter((c) => c.table === 'stays')
  expect(stays.map((c) => [c.data.place_id, c.data.nights, c.data.position])).toEqual([
    ['p-lis', 1, 0],
    ['p-porto', 2, 1],
  ])
  expect(pushed.find((c) => c.table === 'trips')?.data).toMatchObject({
    destination_place_id: 'p-lis',
    end_date: '2027-06-03',
  })
})

test('backpacking with several places: stays with nights, days and Day 1 stop at the first place', async ({ page, api }) => {
  const server = await setup(page, api)
  await page.goto('/')
  await page.getByRole('button', { name: 'Plan a new trip' }).click()
  const dialog = page.getByRole('dialog', { name: 'Where to?' })
  await dialog.getByRole('radio', { name: 'Backpacking' }).check()
  await dialog.getByRole('searchbox', { name: 'Where to?' }).fill('Lis')
  await dialog.getByRole('button', { name: /Lisbon/ }).click()
  await dialog.getByRole('button', { name: 'Add another place' }).click()
  await dialog.getByRole('searchbox', { name: 'Add another place' }).fill('Por')
  await dialog.getByRole('button', { name: /Porto/ }).click()
  await dialog.getByLabel('From').fill('2027-06-01')
  await dialog.getByRole('button', { name: 'Create trip' }).click()

  await expect(page.getByRole('heading', { level: 1, name: 'Lisbon & Porto' })).toBeVisible()
  await expect.poll(() => server.pushes.flat().filter((c) => c.table === 'days').length).toBe(2)
  const pushed = server.pushes.flat()
  expect(pushed.filter((c) => c.table === 'stays')).toHaveLength(2)
  expect(pushed.filter((c) => c.table === 'stops').map((c) => c.data.place_id)).toEqual(['p-lis'])
  expect(pushed.find((c) => c.table === 'trips')?.data).toMatchObject({ travel_style: 'backpacking', end_date: '2027-06-02' })
})

test('Start and end: picked at creation, pinned as home and pushed with the trip', async ({ page, api }) => {
  const server = await setup(page, api)
  await page.goto('/')
  await page.getByRole('button', { name: 'Plan a new trip' }).click()
  const dialog = page.getByRole('dialog', { name: 'Where to?' })
  await dialog.getByRole('searchbox', { name: 'Where to?' }).fill('Lis')
  await dialog.getByRole('button', { name: /Lisbon/ }).click()
  await dialog.getByRole('searchbox', { name: 'Start and end' }).fill('Por')
  await dialog.getByRole('button', { name: /Porto/ }).click()
  await expect(page.getByRole('img', { name: 'Start and end: Porto' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Create trip' }).click()

  await expect(page.getByRole('heading', { level: 1, name: 'Lisbon' })).toBeVisible()
  await expect
    .poll(() => server.pushes.flat().find((c) => c.table === 'trips')?.data?.origin_place_id)
    .toBe('p-porto')
})

test('Where to?: Import a plan creates the trip, syncs it first and opens the import sheet', async ({ page, api }) => {
  const server = await setup(page, api)
  api.mock('GET', '/api/ai-settings', {
    body: { active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid', hint: null, base_url: null, model: null }] },
  })
  await page.goto('/')
  await page.getByRole('button', { name: 'Plan a new trip' }).click()
  const dialog = page.getByRole('dialog', { name: 'Where to?' })
  await dialog.getByRole('searchbox', { name: 'Where to?' }).fill('Por')
  await dialog.getByRole('button', { name: /Porto/ }).click()
  await dialog.getByRole('button', { name: 'Import a plan' }).click()

  // The sheet opens on the new trip; its id is only known once the trip page is up.
  const sheet = page.getByRole('region', { name: 'Import a plan' })
  await page.waitForURL(/\/trips\/[0-9a-f-]{36}/)
  // The import sheet is a lazy chunk on a trip page that is still loading its map: the default 5 s is too tight under load.
  await expect(sheet).toBeVisible({ timeout: 15_000 })
  const tripId = new URL(page.url()).pathname.split('/')[2]
  expect(tripId).toMatch(/^[0-9a-f-]{36}$/)
  const runs = `/api/trips/${tripId}/planner-runs`
  let imported: unknown = null
  let pushedBeforeImport: string[] = []
  let runList: Record<string, unknown>[] = []
  api.mock('GET', runs, { respond: () => runList })
  api.mock('POST', `${runs}/import`, {
    status: 201,
    respond: (request) => {
      imported = request.postDataJSON()
      pushedBeforeImport = server.pushes.flat().map((c) => c.table)
      runList = [
        {
          id: 'imp-1', trip_id: tripId, kind: 'import', day_id: null, status: 'proposed', prompt: 'Day 1: Porto',
          proposal: {
            days: [{ title: 'Porto', notes: null, stops: [{ name: 'Porto', place_id: 'p-porto', unresolved: false, longitude: -8.61, latitude: 41.15, kind: 'sight', duration_minutes: null, reason: 'Old town' }] }],
            assumptions: [], issues: [],
          },
          model: 'm', error: null, error_code: null, applied_days: [], created_by_user_id: null,
          created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z',
        },
      ]
      return runList[0]
    },
  })

  await sheet.getByRole('textbox', { name: 'Your plan' }).fill('Day 1: Porto')
  await sheet.getByRole('button', { name: 'Import', exact: true }).click()
  await expect(sheet.getByRole('button', { name: 'Apply all' })).toBeVisible({ timeout: 15_000 })
  expect(imported).toEqual({ text: 'Day 1: Porto' })
  expect(pushedBeforeImport).toEqual(expect.arrayContaining(['trips', 'days']))
})

test('Where to?: Import a plan is unavailable offline', async ({ page, api, context }) => {
  await setup(page, api)
  await page.goto('/')
  await page.getByRole('button', { name: 'Plan a new trip' }).click()
  const dialog = page.getByRole('dialog', { name: 'Where to?' })
  await context.setOffline(true)
  await expect(dialog.getByRole('button', { name: 'Import a plan' })).toBeDisabled()
  await expect(dialog.getByText('Importing a plan needs a connection.')).toBeVisible()
})

for (const height of [900, 1200]) {
  for (const withTemplates of [false, true]) {
    test(`desktop ${height}px high: Import a plan and Start from a template stay one touch target high${withTemplates ? '' : ' (no templates)'}`, async ({ page, api }) => {
      await setup(page, api)
      const template = {
        id: 'tpl-1', title: 'Portugal coast', description: null, travel_style: 'road_trip', day_count: 10,
        stay_names: ['Lisboa'], preview_points: [[-9.1, 38.7]],
        created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z',
      }
      api.mock('GET', '/api/templates', { body: withTemplates ? [template] : [] })
      await page.setViewportSize({ width: 1440, height })
      await page.goto('/')
      await page.getByRole('button', { name: 'Plan a new trip' }).click()
      const dialog = page.getByRole('dialog', { name: 'Where to?' })
      const importButton = dialog.getByRole('button', { name: 'Import a plan' })
      await expect(importButton).toBeVisible()
      const heights = [(await importButton.boundingBox())!.height]
      if (withTemplates) {
        const entry = dialog.getByRole('button', { name: 'Start from a template' })
        await expect(entry).toBeVisible()
        heights.push((await entry.boundingBox())!.height)
      }
      for (const h of heights) expect(h).toBe(44)
      // The search field sits directly below the heading area, not pushed down by stretched buttons.
      const search = (await dialog.getByRole('searchbox', { name: 'Where to?' }).boundingBox())!
      const title = (await dialog.getByRole('heading', { name: 'Where to?' }).boundingBox())!
      expect(search.y - (title.y + title.height)).toBeLessThan(44 * 3 + 80)
    })
  }
}

test('Where to?: Cancel and Create trip share the footer row equally', async ({ page, api }) => {
  await setup(page, api)
  api.mock('GET', '/api/templates', { body: [] })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.getByRole('button', { name: 'Plan a new trip' }).click()
  const dialog = page.getByRole('dialog', { name: 'Where to?' })
  const cancel = (await dialog.getByRole('button', { name: 'Cancel' }).boundingBox())!
  const create = (await dialog.getByRole('button', { name: 'Create trip' }).boundingBox())!
  expect(Math.abs(cancel.width - create.width)).toBeLessThan(2)
  const panel = (await dialog.boundingBox())!
  expect(cancel.width + create.width).toBeGreaterThan(panel.width * 0.6)
})

// The longest travel-style labels per language (es, fr, de) must stay inside their pills on a narrow phone at 130% text.
for (const locale of ['en', 'de', 'es', 'fr'] as const) {
  test(`Where to?: travel style labels stay inside their pills at 320 px with 130% text (${locale})`, async ({ page, api }) => {
    await setup(page, api)
    api.mock('GET', '/api/auth/me', {
      body: { id: 'u1', email: 'ada@example.com', display_name: '', home_currency: 'EUR', locale, theme: 'system' },
    })
    await page.setViewportSize({ width: 320, height: 640 })
    // ?new=true opens the Where to? sheet directly, so the test does not depend on the translated button label.
    await page.goto('/?new=true')
    // 130% of the 16 px browser default; the rem tokens scale with the root font.
    await page.addStyleTag({ content: 'html { font-size: 20.8px !important; }' })
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByRole('radio')).toHaveCount(3)

    // Measure the real text (a Range over the label's text), not the label box: the label is flex:1, so its box is the pill.
    const fit = await dialog.locator('fieldset.sheet__segments').evaluate((fieldset) => {
      const inside = (a: DOMRect, b: DOMRect) =>
        a.left >= b.left - 1 && a.right <= b.right + 1 && a.top >= b.top - 1 && a.bottom <= b.bottom + 1
      const segments = Array.from(fieldset.querySelectorAll<HTMLElement>('.sheet__segment'))
      const frame = fieldset.getBoundingClientRect()
      const boxes = segments.map((segment) => segment.getBoundingClientRect())
      return {
        frameRight: frame.right,
        frameOnScreen: frame.right <= window.innerWidth + 1,
        segments: segments.map((segment, i) => {
          const label = segment.querySelector<HTMLElement>('.sheet__segment-label')!
          const range = document.createRange()
          range.selectNodeContents(label)
          const text = Array.from(range.getClientRects())
          return {
            text: label.textContent,
            textInPill: text.length > 0 && text.every((r) => inside(r, boxes[i])),
            pillInFieldset: boxes[i].right <= frame.right + 1,
            pillOnScreen: boxes[i].right <= window.innerWidth + 1,
            overlapsNext: i + 1 < boxes.length && boxes[i].right > boxes[i + 1].left + 1,
          }
        }),
      }
    })
    expect(fit.frameOnScreen, "the segment fieldset is on screen").toBe(true)
    expect(fit.segments.map((s) => s.text)).toHaveLength(3)
    for (const s of fit.segments) {
      expect(s.textInPill, `${s.text} text stays inside its pill`).toBe(true)
      expect(s.pillInFieldset, `${s.text} pill stays inside the fieldset`).toBe(true)
      expect(s.pillOnScreen, `${s.text} pill is on screen`).toBe(true)
      expect(s.overlapsNext, `${s.text} does not overlap the next pill`).toBe(false)
    }
  })
}
