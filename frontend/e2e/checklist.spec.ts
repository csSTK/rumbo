import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'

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

function backend(api: Parameters<typeof serveSync>[0], role = 'owner') {
  const server = new FakeSyncServer({ trip, role })
  server.checklist_items.push({
    id: 'c-tent', version: 1, trip_id: TRIP_ID, title: 'Tent', category: 'Gear', assignee_user_id: 'u2',
    checked_at: null, checked_by_user_id: null, position: 0, created_at: NOW, updated_at: NOW, deleted_at: null,
  })
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/members`, {
    body: [
      { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' },
      { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' },
    ],
  })
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', '/api/auth/me', {
    body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'en', theme: 'system' },
  })
  return server
}

test('adds and checks an item offline, then syncs it', async ({ page, context, api }) => {
  api.signedIn()
  const server = backend(api)
  let offline = false
  await page.route('**/api/**', (route) => (offline ? route.abort('internetdisconnected') : route.fallback()))

  await page.goto('/')
  await page.getByRole('link', { name: /Portugal/ }).click()
  await page.locator('.trip-rail').getByRole('link', { name: 'Packing' }).click()
  await expect(page.getByRole('heading', { name: 'Packing list' })).toBeVisible()
  await expect(page.getByRole('checkbox', { name: 'Tent' })).toBeVisible()
  // Desktop: the list lives in the panel without a back link or horizontal overflow.
  const panel = page.locator('.trip-shell__panel')
  await expect(panel.locator('.checklist')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Back to trip' })).toHaveCount(0)
  expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)

  offline = true
  await context.setOffline(true)
  await page.getByLabel('New item').fill('Torch')
  await page.getByRole('radio', { name: 'Custom…' }).check()
  await page.getByLabel('Custom category').fill('Gear')
  await page.getByRole('button', { name: 'Add item' }).click()
  await page.getByRole('checkbox', { name: 'Torch' }).click()
  await expect(page.getByRole('checkbox', { name: 'Torch' })).toBeChecked()
  expect(server.pushes).toHaveLength(0)

  offline = false
  await context.setOffline(false)
  await expect.poll(() => server.checklist_items.find((i) => i.title === 'Torch')?.checked_at).toBeTruthy()
  expect(server.checklist_items.find((i) => i.title === 'Torch')).toMatchObject({ category: 'Gear', checked_by_user_id: 'u1' })
  await expect(page.getByText('Checked by You')).toBeVisible()
})

test('a typed preset label groups under its preset offline, before any pull', async ({ page, context, api }) => {
  api.signedIn()
  const server = backend(api)
  await page.goto(`/trips/${TRIP_ID}/checklist`)
  await expect(page.getByRole('checkbox', { name: 'Tent' })).toBeVisible()
  await context.setOffline(true)
  await page.getByLabel('New item').fill('Rain jacket')
  await page.getByRole('radio', { name: 'Custom…' }).check()
  await page.getByLabel('Custom category').fill('Kleidung')
  await page.getByRole('button', { name: 'Add item' }).click()
  const clothes = page.getByRole('region', { name: 'Clothes' })
  await expect(clothes.getByRole('checkbox', { name: 'Rain jacket' })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Kleidung' })).toHaveCount(0)
  await context.setOffline(false)
  await expect.poll(() => server.checklist_items.find((i) => i.title === 'Rain jacket')?.category).toBe('clothes')
})

test('assigns, filters to mine and deletes an item', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)
  await page.goto(`/trips/${TRIP_ID}/checklist`)
  await page.getByLabel('Assigned to, Tent').selectOption('u1')
  await expect.poll(() => server.checklist_items[0].assignee_user_id).toBe('u1')
  await page.getByRole('button', { name: 'Mine' }).click()
  await expect(page.getByRole('checkbox', { name: 'Tent' })).toBeVisible()
  await page.getByRole('button', { name: 'Delete Tent' }).click()
  await expect.poll(() => server.checklist_items[0].deleted_at).toBeTruthy()
  await expect(page.getByRole('checkbox', { name: 'Tent' })).toHaveCount(0)
})

test('adds an item with a preset category and sees it grouped under its label', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)
  await page.goto(`/trips/${TRIP_ID}/checklist`)
  await page.getByLabel('New item').fill('Rain jacket')
  await page.getByRole('radio', { name: 'Clothes' }).check()
  await page.getByRole('button', { name: 'Add item' }).click()
  await expect.poll(() => server.checklist_items.find((i) => i.title === 'Rain jacket')?.category).toBe('clothes')
  const clothes = page.getByRole('region', { name: 'Clothes' })
  await expect(clothes.getByRole('checkbox', { name: 'Rain jacket' })).toBeVisible()
  // Presets come before the custom 'Gear' group.
  const headings = await page.locator('.checklist__group-title').allTextContents()
  expect(headings).toEqual(['Clothes', 'Gear'])
  // The last used category stays selected for the next item.
  await expect(page.getByRole('radio', { name: 'Clothes' })).toBeChecked()
})

test('sets and clears a quantity with the stepper', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)
  await page.goto(`/trips/${TRIP_ID}/checklist`)
  // Each click reads the rendered quantity, so wait for the re-render before the next one.
  await page.getByRole('button', { name: 'Increase quantity, Tent' }).click()
  await expect(page.getByText('1×')).toBeVisible()
  await page.getByRole('button', { name: 'Increase quantity, Tent' }).click()
  await expect(page.getByText('2×')).toBeVisible()
  await expect.poll(() => server.checklist_items[0].quantity).toBe(2)
  await page.getByRole('button', { name: 'Decrease quantity, Tent' }).click()
  await expect(page.getByText('1×')).toBeVisible()
  await page.getByRole('button', { name: 'Decrease quantity, Tent' }).click()
  await expect(page.getByText('1×')).toHaveCount(0)
  await expect.poll(() => server.checklist_items[0].quantity).toBeNull()
})

test('renames an item inline and syncs the new title', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)
  await page.goto(`/trips/${TRIP_ID}/checklist`)
  await page.getByRole('button', { name: 'Rename Tent' }).click()
  const input = page.getByRole('textbox', { name: 'Item name' })
  await input.fill('   ')
  await expect(page.getByRole('button', { name: 'Save name' })).toBeDisabled()
  await input.fill('Tarp')
  await input.press('Enter')
  await expect(page.getByRole('checkbox', { name: 'Tarp' })).toBeVisible()
  await expect.poll(() => server.checklist_items[0].title).toBe('Tarp')
  await expect.poll(() => server.checklist_items[0].assignee_user_id).toBe('u2')
})

for (const [lang, rename, width] of [['en', 'Rename Tent', 320], ['en', 'Rename Tent', 375], ['de', 'Tent umbenennen', 320], ['de', 'Tent umbenennen', 375]] as const) {
  test(`the item actions row does not overflow at ${width}px in ${lang}`, async ({ page, api }) => {
    api.signedIn()
    backend(api)
    if (lang === 'de') {
      api.mock('GET', '/api/auth/me', {
        body: { id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'de', theme: 'system' },
      })
    }
    await page.setViewportSize({ width, height: 800 })
    await page.goto(`/trips/${TRIP_ID}/checklist`)
    const actions = page.locator('.checklist__actions').first()
    await expect(page.getByRole('button', { name: rename })).toBeVisible()
    const m = await actions.evaluate((el) => ({
      scroll: el.scrollWidth, client: el.clientWidth, card: el.closest('li')!.scrollWidth, cardClient: el.closest('li')!.clientWidth,
      doc: document.documentElement.scrollWidth,
    }))
    expect(m.scroll).toBeLessThanOrEqual(m.client)
    expect(m.card).toBeLessThanOrEqual(m.cardClient)
    expect(m.doc).toBeLessThanOrEqual(width)
  })
}

test('viewers see the list read-only', async ({ page, api }) => {
  api.signedIn()
  backend(api, 'viewer')
  await page.goto(`/trips/${TRIP_ID}/checklist`)
  await expect(page.getByRole('checkbox', { name: 'Tent' })).toBeDisabled()
  await expect(page.getByLabel('New item')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^Delete/ })).toHaveCount(0)
})

test('copies items from another trip while offline, then syncs them', async ({ page, context, api }) => {
  api.signedIn()
  const server = backend(api)
  const OTHER = '22222222-2222-4222-8222-222222222222'
  server.trips.push({ ...server.trips[0], id: OTHER, title: 'Alps' })
  server.memberships.push({ trip_id: OTHER, role: 'owner' })
  for (const [i, [title, category, quantity]] of [['Tent', 'Gear', null], ['Boots', 'Clothes', 2], ['Socks', 'Clothes', null], ['Torch', 'Gear', null], ['Hat', null, null]].entries()) {
    server.checklist_items.push({
      id: `c-${i}`, version: 1, trip_id: OTHER, title, category, quantity, assignee_user_id: 'u2',
      checked_at: NOW, checked_by_user_id: 'u2', position: i, created_at: NOW, updated_at: NOW, deleted_at: null,
    } as never)
  }
  let offline = false
  await page.route('**/api/**', (route) => (offline ? route.abort('internetdisconnected') : route.fallback()))

  await page.goto(`/trips/${TRIP_ID}/checklist`)
  await expect(page.getByRole('checkbox', { name: 'Tent' })).toBeVisible()
  offline = true
  await context.setOffline(true)
  await page.getByRole('button', { name: 'Copy items from…' }).click()
  await page.getByRole('dialog').getByRole('button', { name: /Alps/ }).click()
  await expect(page.getByText('4 items added')).toBeVisible()
  await expect(page.getByRole('checkbox', { name: /Boots/ })).not.toBeChecked()
  await expect(page.getByText('2×')).toBeVisible()

  offline = false
  await context.setOffline(false)
  const copied = () => server.checklist_items.find((i) => i.trip_id === TRIP_ID && i.title === 'Boots')
  await expect.poll(copied).toMatchObject({ category: 'clothes', quantity: 2 })
  const order = () =>
    server.checklist_items
      .filter((i) => i.trip_id === TRIP_ID && !i.deleted_at)
      .sort((a, b) => (a.position as number) - (b.position as number))
      .map((i) => i.title)
  await expect.poll(order).toEqual(['Tent', 'Boots', 'Socks', 'Torch', 'Hat'])
  expect(copied()?.assignee_user_id ?? null).toBeNull()
  expect(copied()?.checked_at ?? null).toBeNull()
})

test('viewers do not get the copy action', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api, 'viewer')
  server.trips.push({ ...server.trips[0], id: '22222222-2222-4222-8222-222222222222', title: 'Alps' })
  server.memberships.push({ trip_id: '22222222-2222-4222-8222-222222222222', role: 'owner' })
  server.checklist_items.push({ ...server.checklist_items[0], id: 'c-x', trip_id: '22222222-2222-4222-8222-222222222222' })
  await page.goto(`/trips/${TRIP_ID}/checklist`)
  await expect(page.getByRole('checkbox', { name: 'Tent' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Copy items from…' })).toHaveCount(0)
})

test('suggests items with AI, adds only the ticked ones and syncs them', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)
  api.mock('GET', '/api/ai-settings', {
    body: { active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid' }] },
  })
  api.mock('POST', `/api/trips/${TRIP_ID}/checklist/suggestions`, {
    body: {
      items: [
        { title: 'Rain jacket', category: 'Clothing', quantity: 1 },
        { title: 'Sunscreen', category: 'Health', quantity: null },
        { title: 'Power bank', category: null, quantity: null },
      ],
    },
  })
  await page.goto(`/trips/${TRIP_ID}/checklist`)
  await page.getByRole('button', { name: 'Suggest items' }).click()
  const dialog = page.getByRole('dialog', { name: 'Suggest items' })
  await dialog.getByRole('button', { name: 'Get suggestions' }).click()
  await expect(dialog.getByRole('heading', { name: 'Clothing' })).toBeVisible()
  await dialog.getByRole('checkbox', { name: /Sunscreen/ }).click()
  expect(server.pushes).toHaveLength(0)
  await dialog.getByRole('button', { name: 'Add selected (2)' }).click()
  await expect(page.getByText('2 items added')).toBeVisible()
  await expect.poll(() => server.checklist_items.map((i) => i.title).sort()).toEqual(['Power bank', 'Rain jacket', 'Tent'])
})

test('the Suggest items sheet covers the viewport from inside the desktop panel', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  api.mock('GET', '/api/ai-settings', {
    body: { active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid' }] },
  })
  api.mock('POST', `/api/trips/${TRIP_ID}/checklist/suggestions`, {
    body: { items: [{ title: 'Rain jacket', category: 'Clothing', quantity: 1 }] },
  })
  await page.goto(`/trips/${TRIP_ID}/checklist`)
  await expect(page.getByRole('checkbox', { name: 'Tent' })).toBeVisible()
  await page.getByRole('button', { name: 'Suggest items' }).click()
  const dialog = page.getByRole('dialog', { name: 'Suggest items' })
  await dialog.getByRole('button', { name: 'Get suggestions' }).click()
  await expect(dialog.getByRole('heading', { name: 'Clothing' })).toBeVisible()
  const vp = page.viewportSize()!
  const backdrop = await page.locator('.sheet-backdrop').boundingBox()
  expect(backdrop).toMatchObject({ x: 0, y: 0, width: vp.width, height: vp.height })
  // Poll: the sheet slides in, so its box settles after the open animation.
  await expect
    .poll(async () => {
      const box = (await dialog.boundingBox())!
      return box.x >= 0 && box.x + box.width <= vp.width && box.y + box.height <= vp.height + 1
    })
    .toBe(true)
})

test('disables suggestions without an AI key', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  api.mock('GET', '/api/ai-settings', { body: { active_provider: null, providers: [] } })
  await page.goto(`/trips/${TRIP_ID}/checklist`)
  await expect(page.getByRole('button', { name: 'Suggest items' })).toBeDisabled()
  await expect(page.getByText(/Add your API key in the AI settings/)).toBeVisible()
})

test('adds a private item offline in Mine, syncs it and never shows another member\'s private item', async ({ page, context, api }) => {
  api.signedIn()
  const server = backend(api)
  // Another member's private item reaches this member only as a blank tombstone.
  server.checklist_items.push({
    id: 'c-secret', version: 1, trip_id: TRIP_ID, title: 'Surprise gift', category: null, assignee_user_id: 'u2',
    private_user_id: 'u2', checked_at: null, checked_by_user_id: null, position: 1, created_at: NOW, updated_at: NOW, deleted_at: null,
  })
  let offline = false
  await page.route('**/api/**', (route) => (offline ? route.abort('internetdisconnected') : route.fallback()))
  await page.goto(`/trips/${TRIP_ID}/checklist`)
  await expect(page.getByRole('checkbox', { name: 'Tent' })).toBeVisible()
  await expect(page.getByText('Surprise gift')).toHaveCount(0)

  offline = true
  await context.setOffline(true)
  await page.getByRole('button', { name: 'Mine' }).click()
  await expect(page.getByRole('switch', { name: 'Private' })).toBeChecked()
  await expect(page.getByText('Only you can see this')).toBeVisible()
  await page.getByLabel('New item').fill('Sunscreen')
  await page.getByRole('button', { name: 'Add item' }).click()
  await expect(page.getByRole('checkbox', { name: 'Sunscreen' })).toBeVisible()
  await expect(page.getByLabel('Private item: Sunscreen')).toBeVisible()

  offline = false
  await context.setOffline(false)
  await expect.poll(() => server.checklist_items.find((i) => i.title === 'Sunscreen')?.private_user_id).toBe('u1')
  expect(server.checklist_items.find((i) => i.title === 'Sunscreen')?.assignee_user_id).toBe('u1')
  await expect(page.getByText('Surprise gift')).toHaveCount(0)
})

test('suggestions with an occasion from the Mine view are added private and assigned to me', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)
  api.mock('GET', '/api/ai-settings', {
    body: { active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid' }] },
  })
  let body: unknown = null
  api.mock('POST', `/api/trips/${TRIP_ID}/checklist/suggestions`, {
    body: { items: [{ title: 'Party dress', category: 'clothes', quantity: 1 }] },
  })
  page.on('request', (request) => {
    if (request.url().endsWith('/checklist/suggestions')) body = JSON.parse(request.postData() ?? 'null')
  })
  await page.goto(`/trips/${TRIP_ID}/checklist`)
  await page.getByRole('button', { name: 'Mine' }).click()
  await page.getByRole('button', { name: 'Suggest items' }).click()
  const dialog = page.getByRole('dialog', { name: 'Suggest items' })
  await dialog.getByRole('button', { name: 'Couple' }).click()
  await dialog.getByLabel('Occasion or plans').fill("New Year's Eve party")
  await dialog.getByRole('button', { name: 'Get suggestions' }).click()
  await dialog.getByRole('button', { name: 'Add selected (1)' }).click()
  await expect.poll(() => server.checklist_items.find((i) => i.title === 'Party dress')?.private_user_id).toBe('u1')
  expect(body).toEqual({ party: 'couple', occasion: "New Year's Eve party", for_me: true })
})

test('lists shared items before my private ones, reorders within the group and moves toggled items to the end of the other group', async ({ page, context, api }) => {
  test.setTimeout(90_000)
  api.signedIn()
  const server = backend(api)
  server.checklist_items[0].assignee_user_id = null
  let offline = false
  await page.route('**/api/**', (route) => (offline ? route.abort('internetdisconnected') : route.fallback()))
  const gear = page.getByRole('region', { name: 'Gear' })
  const order = () => gear.getByRole('checkbox').evaluateAll((boxes) => boxes.map((b) => b.getAttribute('aria-label') ?? (b as HTMLInputElement).labels?.[0]?.textContent ?? ''))
  const shared = () =>
    server.checklist_items.filter((i) => !i.deleted_at && i.private_user_id == null).sort((a, b) => (a.position as number) - (b.position as number)).map((i) => i.title)
  const priv = () =>
    server.checklist_items.filter((i) => !i.deleted_at && i.private_user_id === 'u1').sort((a, b) => (a.position as number) - (b.position as number)).map((i) => i.title)

  await page.goto(`/trips/${TRIP_ID}/checklist`)
  await expect(page.getByRole('checkbox', { name: 'Tent' })).toBeVisible()

  // A private item is added first, a shared one after it: the list still shows the shared item first.
  await page.getByLabel('New item').fill('Pegs')
  await page.getByRole('radio', { name: 'Gear' }).check()
  await page.getByRole('switch', { name: 'Private' }).check()
  await page.getByRole('button', { name: 'Add item' }).click()
  await expect(page.getByLabel('Private item: Pegs')).toBeVisible()
  await expect.poll(priv).toEqual(['Pegs'])
  await page.getByLabel('New item').fill('Pole')
  await page.getByRole('switch', { name: 'Private' }).uncheck()
  await page.getByRole('button', { name: 'Add item' }).click()
  await expect.poll(shared).toEqual(['Tent', 'Pole'])
  await expect.poll(order).toEqual(['Tent', 'Pole', 'Pegs'])

  // Reorder inside the shared group; the private row is not a drop target past the group.
  await page.getByRole('button', { name: 'Reorder Pole' }).focus()
  await page.keyboard.press('ArrowUp')
  await expect.poll(order).toEqual(['Pole', 'Tent', 'Pegs'])
  await expect.poll(shared).toEqual(['Pole', 'Tent'])
  await page.getByRole('button', { name: 'Reorder Tent' }).focus()
  await page.keyboard.press('ArrowDown')
  await expect.poll(order).toEqual(['Pole', 'Tent', 'Pegs'])
  expect(priv()).toEqual(['Pegs'])
  // The order survives a reload (rendered from the local store).
  await page.reload()
  await expect.poll(order).toEqual(['Pole', 'Tent', 'Pegs'])
  // Wipe the local store so the next reload pulls the server order like a fresh device (sync round trip).
  const cdp = await context.newCDPSession(page)
  await cdp.send('Storage.clearDataForOrigin', { origin: new URL(page.url()).origin, storageTypes: 'indexeddb' })
  await cdp.detach()
  await page.reload()
  await expect.poll(order).toEqual(['Pole', 'Tent', 'Pegs'])

  // Online: private moves to the end of the private group, shared again to the end of the shared one.
  await page.getByRole('button', { name: 'Make private, Pole' }).click()
  await expect.poll(order).toEqual(['Tent', 'Pegs', 'Pole'])
  await expect.poll(priv).toEqual(['Pegs', 'Pole'])
  await page.getByRole('button', { name: 'Share with the trip, Pole' }).click()
  await expect.poll(order).toEqual(['Tent', 'Pole', 'Pegs'])
  await expect.poll(shared).toEqual(['Tent', 'Pole'])

  // Offline: the same moves happen locally and reach the server afterwards.
  offline = true
  await context.setOffline(true)
  await page.getByRole('button', { name: 'Make private, Tent' }).click()
  await expect.poll(order).toEqual(['Pole', 'Pegs', 'Tent'])
  await page.getByRole('button', { name: 'Share with the trip, Tent' }).click()
  await expect.poll(order).toEqual(['Pole', 'Tent', 'Pegs'])
  await page.getByRole('button', { name: 'Make private, Pole' }).click()
  await expect.poll(order).toEqual(['Tent', 'Pegs', 'Pole'])
  offline = false
  await context.setOffline(false)
  await expect.poll(shared).toEqual(['Tent'])
  await expect.poll(priv).toEqual(['Pegs', 'Pole'])
  await expect.poll(order).toEqual(['Tent', 'Pegs', 'Pole'])
})
