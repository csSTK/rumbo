import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: null, end_date: null, travel_style: 'road_trip',
  vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}
const session = { id: 'sess-1', trip_id: TRIP_ID, title: null, created_at: NOW, last_message_at: NOW }
const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`

const providers = (status: string) => [
  { provider: 'anthropic', status, hint: null, base_url: null, model: null },
]

const emptyPreview = (ops: number[]) => ({ mode: null, op_indexes: ops, unsimulated_op_indexes: [], days: [], added_stops: [], removed_stops: [], moved_stops: [] })

async function blockTiles(page: Page) {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 } })
      : route.fulfill({ status: 200, body: '' }),
  )
}

type Chat = ReturnType<Page['locator']>

/** The conversation's messages by role: a named list of listitems. */
const bubbles = (chat: Chat) => chat.getByRole('list', { name: 'Conversation' }).locator('> [role="listitem"]')
const bubble = (chat: Chat, text: string) => bubbles(chat).filter({ hasText: text })

function backend(api: Parameters<Parameters<typeof test>[2]>[0]['api'], status = 'valid') {
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-s1', 'Lisbon', -9.14, 38.72)
  server.addPlace('p-porto', 'Porto', -8.61, 41.15)
  server.addStop('s1', 'd1', 0, 'p-s1')
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', '/api/ai-settings', {
    body: { active_provider: status === 'not_set' ? null : 'anthropic', providers: providers(status) },
  })
  return server
}

test('assistant: stream a reply, confirm a proposal, the trip updates', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)
  await blockTiles(page)
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [] })
  api.mock('POST', `/api/trips/${TRIP_ID}/chat-sessions`, { status: 201, body: session })
  const proposal = { summary: 'Add Porto to day 1', ops: [{ op: 'add_stop', label: 'Add Porto' }] }
  await page.route('**/api/chat-sessions/sess-1/messages', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body:
        sse('text', { delta: 'Porto is a ' }) +
        sse('text', { delta: 'great stop.' }) +
        sse('proposal', { message_id: 'm1', ...proposal, status: 'pending' }) +
        sse('done', { message_id: 'm1', limit_reached: false, cut_off: false, places: [], travel_results: [] }),
    }),
  )
  api.mock('GET', '/api/chat-messages/m1/preview', { body: emptyPreview([0]) })
  api.mock('POST', '/api/chat-messages/m1/confirm', {
    respond: () => {
      server.addStop('s2', 'd1', 1, 'p-porto')
      return { message: { id: 'm1', role: 'assistant', content: [], proposal, proposal_status: 'confirmed', created_at: NOW }, applied: 1 }
    },
  })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const chat = page.getByRole('region', { name: 'Assistant' })
  await chat.getByRole('textbox', { name: 'Message' }).fill('Add Porto')
  await chat.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(bubble(chat, 'Porto is a great stop.')).toBeVisible()
  // The reply announcer is the polite live region (.visually-hidden); the proposal card's "What changes" preview is also role=status.
  await expect(chat.locator('.visually-hidden[role="status"]')).toHaveText('Porto is a great stop.')

  const card = chat.getByRole('group', { name: 'Proposed changes' })
  await expect(card.getByText('Add Porto', { exact: true })).toBeVisible()
  await card.getByRole('button', { name: 'Confirm' }).click()
  await expect(card.getByText('Applied')).toBeVisible()

  await chat.getByRole('button', { name: 'Back to trip' }).click()
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await sheet.getByRole('button', { name: 'Day 1', exact: true }).click()
  await expect(sheet.getByRole('list', { name: 'Timeline of Day 1' }).locator('.stop-row')).toHaveCount(2)
  await expect(sheet.getByText('Porto')).toBeVisible()
})

test('assistant: the sparkle button is hidden without a valid AI key', async ({ page, api }) => {
  api.signedIn()
  backend(api, 'not_set')
  await blockTiles(page)
  await page.goto(`/trips/${TRIP_ID}`)
  await expect(page.getByRole('region', { name: 'Day plan' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Ask the assistant' })).toHaveCount(0)
})

test('assistant: reduced motion switches the message animation and press scale off', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [session] })
  api.mock('GET', '/api/chat-sessions/sess-1/messages', {
    body: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'Hi' }], proposal: null, proposal_status: null, created_at: NOW }],
  })
  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const message = page.locator('.chat__message').first()
  await expect(message).toBeVisible()
  const motion = await message.evaluate((el) => ({
    duration: parseFloat(getComputedStyle(el).animationDuration),
    scale: getComputedStyle(document.documentElement).getPropertyValue('--press-scale').trim(),
  }))
  expect(motion.duration).toBeLessThan(0.001)
  expect(motion.scale).toBe('1')
})

test('assistant: focus goes to the input, Escape closes and focus returns to the sparkle button', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [] })
  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  await expect(page.getByRole('textbox', { name: 'Message' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('region', { name: 'Assistant' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Ask the assistant' })).toBeFocused()
})

test('assistant: a delayed stream shows the working indicator, then the reply', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [session] })
  api.mock('GET', '/api/chat-sessions/sess-1/messages', { body: [] })
  await page.route('**/api/chat-sessions/sess-1/messages', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    await new Promise((resolve) => setTimeout(resolve, 1500))
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: sse('text', { delta: 'Here you go.' }) + sse('done', { message_id: 'm2', limit_reached: false }),
    })
  })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const chat = page.getByRole('region', { name: 'Assistant' })
  await chat.getByRole('textbox', { name: 'Message' }).fill('Hello')
  await chat.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(chat.getByRole('img', { name: 'Thinking…' })).toBeVisible()
  await expect(bubble(chat, 'Here you go.')).toBeVisible()
  await expect(chat.getByRole('img', { name: 'Thinking…' })).toHaveCount(0)
})

test('assistant: an aborted stream is followed by the stored reply', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [{ ...session, turn_running: false }] })
  let sent = false
  await page.route('**/api/chat-sessions/sess-1/messages', async (route) => {
    if (route.request().method() === 'POST') {
      sent = true
      return route.abort('connectionreset')
    }
    const stored = [
      { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Hello' }], proposal: null, proposal_status: null, created_at: 'x' },
      { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Recovered reply.' }], proposal: null, proposal_status: null, created_at: 'x' },
    ]
    await route.fulfill({ json: sent ? stored : [] })
  })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const chat = page.getByRole('region', { name: 'Assistant' })
  await chat.getByRole('textbox', { name: 'Message' }).fill('Hello')
  await chat.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(chat.getByRole('img', { name: 'Still working on your last message…' })).toBeVisible()
  await expect(bubble(chat, 'Recovered reply.')).toBeVisible({ timeout: 10_000 })
  await expect(chat.getByRole('img', { name: /Thinking…|Still working/ })).toHaveCount(0)
  await expect(chat.getByRole('textbox', { name: 'Message' })).toHaveValue('')
})

test('assistant: a reply shows a place card, Add to day returns a proposal card', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [] })
  api.mock('POST', `/api/trips/${TRIP_ID}/chat-sessions`, { status: 201, body: session })
  const place = { place_id: 'p-porto', name: 'Porto', category: 'cafe', lat: 41.15, lon: -8.61, opening_hours: 'Mo-Su 08:00-20:00' }
  await page.route('**/api/chat-sessions/sess-1/messages', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: sse('text', { delta: 'Try Porto.' }) + sse('done', { message_id: 'm1', limit_reached: false, places: [place] }),
    }),
  )
  api.mock('GET', '/api/chat-messages/m2/preview', { body: emptyPreview([0]) })
  api.mock('POST', '/api/chat-messages/m1/add-place', {
    body: {
      id: 'm2',
      role: 'assistant',
      content: [{ type: 'text', text: 'Proposed adding 1 place(s) to a day.' }],
      proposal: {
        summary: '',
        summary_code: 'add_places',
        summary_params: { count: 1 },
        ops: [{ op: 'add_stop', label: 'Add Porto to day 1' }],
        display: [{ code: 'add_stop', params: { name: 'Porto', day: 1 } }],
      },
      proposal_status: 'pending',
      created_at: NOW,
    },
  })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const chat = page.getByRole('region', { name: 'Assistant' })
  await chat.getByRole('textbox', { name: 'Message' }).fill('Coffee in Porto?')
  await chat.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(chat.getByText('Mo-Su 08:00-20:00')).toBeVisible()
  await chat.getByRole('button', { name: 'Add to day 1: Porto' }).click()
  const card = chat.getByRole('group', { name: 'Proposed changes' })
  await expect(card.getByText('Add 1 place to a day')).toBeVisible()
  await expect(card.getByText('Add Porto to day 1')).toBeVisible()
})

test('assistant: Stop generating ends a pending reply and gives the input back', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [session] })
  api.mock('GET', '/api/chat-sessions/sess-1/messages', { body: [] })
  await page.route('**/api/chat-sessions/sess-1/messages', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    await new Promise((resolve) => setTimeout(resolve, 8000)) // never answers within the test
    await route.abort().catch(() => {})
  })
  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const chat = page.getByRole('region', { name: 'Assistant' })
  await chat.getByRole('textbox', { name: 'Message' }).fill('Plan a long one')
  await chat.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(chat.getByRole('button', { name: 'Stop generating' })).toBeVisible()
  await chat.getByRole('button', { name: 'Stop generating' }).click()
  await expect(chat.getByRole('button', { name: 'Stop generating' })).toHaveCount(0)
  await expect(chat.getByRole('textbox', { name: 'Message' })).toBeEnabled()
  await expect(chat.getByRole('alert')).toHaveCount(0)
})

test('assistant: Continue appears when the reply hit the limit and asks to go on', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [session] })
  api.mock('GET', '/api/chat-sessions/sess-1/messages', { body: [] })
  const bodies: string[] = []
  await page.route('**/api/chat-sessions/sess-1/messages', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    bodies.push(route.request().postData() ?? '')
    const limit = bodies.length === 1
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: sse('text', { delta: limit ? 'First part.' : 'Second part.' }) + sse('done', { message_id: `m${bodies.length}`, limit_reached: limit }),
    })
  })
  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const chat = page.getByRole('region', { name: 'Assistant' })
  await chat.getByRole('textbox', { name: 'Message' }).fill('Plan everything')
  await chat.getByRole('button', { name: 'Send', exact: true }).click()
  await chat.getByRole('button', { name: 'Continue' }).click()
  await expect(bubble(chat, 'Second part.')).toBeVisible()
  expect(JSON.parse(bodies[1]).text).toBe('Please continue.')
  await expect(chat.getByRole('button', { name: 'Continue' })).toHaveCount(0)
})

test('assistant: unticking an op narrows the preview and the confirm to the rest', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  const proposal = {
    summary: 'Two changes',
    ops: [
      { op: 'add_stop', label: 'Add Porto' },
      { op: 'add_stop', label: 'Add Braga' },
    ],
  }
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [session] })
  api.mock('GET', '/api/chat-sessions/sess-1/messages', {
    body: [{ id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Here you go' }], proposal, proposal_status: 'pending', created_at: NOW }],
  })
  const previewOps: string[] = []
  api.mock('GET', '/api/chat-messages/m1/preview', {
    respond: (request) => {
      const ops = new URL(request.url()).searchParams.get('ops') ?? ''
      previewOps.push(ops)
      return emptyPreview(ops.split(',').map(Number))
    },
  })
  let confirmBody: unknown = null
  api.mock('POST', '/api/chat-messages/m1/confirm', {
    respond: (request) => {
      confirmBody = request.postDataJSON()
      return { message: { id: 'm1', role: 'assistant', content: [], proposal, proposal_status: 'confirmed', created_at: NOW }, applied: 1 }
    },
  })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const card = page.getByRole('region', { name: 'Assistant' }).getByRole('group', { name: 'Proposed changes' })
  await expect.poll(() => previewOps).toContain('0,1')
  await card.getByRole('checkbox', { name: 'Add Braga' }).uncheck()
  await expect.poll(() => previewOps).toContain('0')
  await card.getByRole('button', { name: 'Confirm' }).click()
  await expect(card.getByText('Applied')).toBeVisible()
  expect(confirmBody).toEqual({ op_indexes: [0] })
})

test('assistant: a shrink card lists its moves and an unticked one is left out of the confirm', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  const move = (stop: string, name: string) => ({
    op: 'move_stop', label: `Move ${name} to day 2`, stop_id: stop, day_id: 'd2',
  })
  const shown = (name: string) => ({ code: 'move_stop', params: { name, day: 2, from_day: 3, shrink_op: 0 } })
  const proposal = {
    summary: 'Shorter Lisbon',
    ops: [{ op: 'set_stay_nights', label: 'Change Lisbon from 3 to 2 nights', stay_id: 'stay-1', nights: 2 }, move('st1', 'Belem Tower'), move('st2', 'Time Out Market')],
    display: [
      { code: 'set_stay_nights_shrinks', params: { name: 'Lisbon', old: 3, new: 2, listed_stops: ['st1', 'st2'] } },
      shown('Belem Tower'),
      shown('Time Out Market'),
    ],
  }
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [session] })
  api.mock('GET', '/api/chat-sessions/sess-1/messages', {
    body: [{ id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Here you go' }], proposal, proposal_status: 'pending', created_at: NOW }],
  })
  api.mock('GET', '/api/chat-messages/m1/preview', {
    respond: (request) => emptyPreview((new URL(request.url()).searchParams.get('ops') ?? '').split(',').map(Number)),
  })
  let confirmBody: unknown = null
  api.mock('POST', '/api/chat-messages/m1/confirm', {
    respond: (request) => {
      confirmBody = request.postDataJSON()
      const proposal_applied = { op_indexes: [0, 1], undo: null, days: [] }
      return { message: { id: 'm1', role: 'assistant', content: [], proposal, proposal_status: 'confirmed', proposal_applied, created_at: NOW }, applied: 2, proposal_applied }
    },
  })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const card = page.getByRole('region', { name: 'Assistant' }).getByRole('group', { name: 'Proposed changes' })
  const moves = card.getByRole('list', { name: 'Stops on the removed days' })
  await expect(moves.getByRole('checkbox')).toHaveCount(2)
  await moves.getByRole('checkbox', { name: 'Move Time Out Market to day 2' }).uncheck()
  await expect(moves.getByText('This stop will be removed with its day.')).toBeVisible()
  await card.getByRole('button', { name: 'Confirm' }).click()
  await expect(card.getByText('Applied')).toBeVisible()
  await expect(moves.getByRole('listitem').filter({ hasText: 'Time Out Market' })).toContainText('Removed with its day')
  expect(confirmBody).toEqual({ op_indexes: [0, 1] })
})

test('assistant: Undo after a confirm pushes the undo changes', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)
  await blockTiles(page)
  const proposal = { summary: 'Add Porto to day 1', ops: [{ op: 'add_stop', label: 'Add Porto' }] }
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [session] })
  api.mock('GET', '/api/chat-sessions/sess-1/messages', {
    body: [{ id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Here you go' }], proposal, proposal_status: 'pending', created_at: NOW }],
  })
  api.mock('GET', '/api/chat-messages/m1/preview', { body: emptyPreview([0]) })
  api.mock('POST', '/api/chat-messages/m1/confirm', {
    respond: () => {
      server.addStop('s2', 'd1', 1, 'p-porto')
      const proposal_applied = {
        op_indexes: [0],
        undo: [{ table: 'stops', id: 's2', base_version: 1, deleted: true, data: {} }],
        days: [{ day_id: 'd1', version: 1, lodging_id: null, stops: [{ id: 's1', version: 1 }, { id: 's2', version: 1 }] }],
      }
      return { message: { id: 'm1', role: 'assistant', content: [], proposal, proposal_status: 'confirmed', proposal_applied, created_at: NOW }, applied: 1, proposal_applied }
    },
  })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const card = page.getByRole('region', { name: 'Assistant' }).getByRole('group', { name: 'Proposed changes' })
  await card.getByRole('button', { name: 'Confirm' }).click()
  // The card reads "Undoing…" until the undo's sync round trip is through, and how long that takes
  // depends on the load: wait for the push that carries the undo (test timeout), not for a guessed delay.
  const undoPushed = page.waitForResponse((res) => {
    const request = res.request()
    if (request.method() !== 'POST' || !res.url().endsWith('/api/sync')) return false
    const changes = (request.postDataJSON() as { changes: { id: string; deleted?: boolean }[] }).changes
    return changes.some((c) => c.id === 's2' && c.deleted === true)
  })
  await card.getByRole('button', { name: 'Undo' }).click()
  await undoPushed
  await expect(card.getByText(/^Undone/)).toBeVisible()
  await expect(card.getByRole('button', { name: 'Undo' })).toHaveCount(0)
  await expect
    .poll(() => server.pushes.flat().some((c) => c.table === 'stops' && c.id === 's2' && c.deleted === true && c.base_version === 1))
    .toBe(true)
})

test('assistant: Undo offline says it syncs later and pushes the undo changes once back online', async ({ page, context, api }) => {
  api.signedIn()
  const server = backend(api)
  await blockTiles(page)
  const proposal = { summary: 'Add Porto to day 1', ops: [{ op: 'add_stop', label: 'Add Porto' }] }
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [session] })
  api.mock('GET', '/api/chat-sessions/sess-1/messages', {
    body: [{ id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Here you go' }], proposal, proposal_status: 'pending', created_at: NOW }],
  })
  api.mock('GET', '/api/chat-messages/m1/preview', { body: emptyPreview([0]) })
  api.mock('POST', '/api/chat-messages/m1/confirm', {
    respond: () => {
      server.addStop('s2', 'd1', 1, 'p-porto')
      const proposal_applied = {
        op_indexes: [0],
        undo: [{ table: 'stops', id: 's2', base_version: 1, deleted: true, data: {} }],
        days: [{ day_id: 'd1', version: 1, lodging_id: null, stops: [{ id: 's1', version: 1 }, { id: 's2', version: 1 }] }],
      }
      return { message: { id: 'm1', role: 'assistant', content: [], proposal, proposal_status: 'confirmed', proposal_applied, created_at: NOW }, applied: 1, proposal_applied }
    },
  })
  // Playwright answers routed requests even when the context is offline; a real network would fail them.
  let offline = false
  await page.route('**/api/**', (route) => (offline ? route.abort('internetdisconnected') : route.fallback()))

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const card = page.getByRole('region', { name: 'Assistant' }).getByRole('group', { name: 'Proposed changes' })
  await card.getByRole('button', { name: 'Confirm' }).click()
  await expect(card.getByRole('button', { name: 'Undo' })).toBeEnabled()
  // The confirm's own sync must be done before the undo is judged by what is pushed afterwards.
  const pushesBefore = server.pushes.length

  offline = true
  await context.setOffline(true)
  await card.getByRole('button', { name: 'Undo' }).click()
  await expect(card.getByText('Undone. Syncs when you are back online.')).toBeVisible()
  expect(server.pushes.slice(pushesBefore).flat().some((c) => c.id === 's2' && c.deleted === true)).toBe(false)

  offline = false
  await context.setOffline(false)
  await expect
    .poll(() => server.pushes.flat().some((c) => c.table === 'stops' && c.id === 's2' && c.deleted === true && c.base_version === 1))
    .toBe(true)
})

// The local undo write plus the refused push can exceed the default 5 s expect timeout under load.
const SLOW = 20_000

test('assistant: an offline Undo the server refuses later (no longer allowed) reads as not undone', async ({ page, context, api }) => {
  test.setTimeout(60_000) // cold page load plus the chat sheet and a refused push on a busy machine
  api.signedIn()
  const server = backend(api)
  await blockTiles(page)
  const proposal = { summary: 'Add Porto to day 1', ops: [{ op: 'add_stop', label: 'Add Porto' }] }
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [session] })
  api.mock('GET', '/api/chat-sessions/sess-1/messages', {
    body: [{ id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Here you go' }], proposal, proposal_status: 'pending', created_at: NOW }],
  })
  api.mock('GET', '/api/chat-messages/m1/preview', { body: emptyPreview([0]) })
  api.mock('POST', '/api/chat-messages/m1/confirm', {
    respond: () => {
      server.addStop('s2', 'd1', 1, 'p-porto')
      const proposal_applied = {
        op_indexes: [0],
        undo: [{ table: 'stops', id: 's2', base_version: 1, deleted: true, data: {} }],
        days: [{ day_id: 'd1', version: 1, lodging_id: null, stops: [{ id: 's1', version: 1 }, { id: 's2', version: 1 }] }],
      }
      return { message: { id: 'm1', role: 'assistant', content: [], proposal, proposal_status: 'confirmed', proposal_applied, created_at: NOW }, applied: 1, proposal_applied }
    },
  })
  let offline = false
  let refuse = false
  await page.route('**/api/**', (route) => (offline ? route.abort('internetdisconnected') : route.fallback()))
  // The member was demoted to viewer while offline: the server refuses the undo's delete with forbidden.
  await page.route('**/api/sync', (route) => {
    if (route.request().method() !== 'POST' || !refuse) return route.fallback()
    const { changes } = route.request().postDataJSON() as { changes: { table: string; id: string; deleted?: boolean }[] }
    if (!changes.some((c) => c.deleted === true)) return route.fallback()
    return route.fulfill({ status: 409, json: { results: changes.map((c) => ({ table: c.table, id: c.id, status: 'rejected', code: 'forbidden' })) } })
  })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const card = page.getByRole('region', { name: 'Assistant' }).getByRole('group', { name: 'Proposed changes' })
  await card.getByRole('button', { name: 'Confirm' }).click()
  await expect(card.getByRole('button', { name: 'Undo' })).toBeEnabled({ timeout: SLOW })

  offline = true
  await context.setOffline(true)
  await card.getByRole('button', { name: 'Undo' }).click()
  await expect(card.getByText('Undone. Syncs when you are back online.')).toBeVisible({ timeout: SLOW })

  refuse = true
  offline = false
  const refused = page.waitForResponse((r) => r.url().includes('/api/sync') && r.request().method() === 'POST' && r.status() === 409, { timeout: SLOW })
  await context.setOffline(false)
  await refused
  await expect(card.getByText('Not undone. You can no longer edit this trip. Nothing was removed.')).toBeVisible({ timeout: SLOW })
  await expect(card.getByText(/^Undone/)).toHaveCount(0)
  await expect(card.getByRole('button', { name: 'Undo' })).toHaveCount(0)
})

test('assistant: an Undo the server refuses says so and brings the stop back', async ({ page, api }) => {
  test.setTimeout(60_000) // cold page load plus the chat sheet and a refused push on a busy machine
  api.signedIn()
  const server = backend(api)
  await blockTiles(page)
  const proposal = { summary: 'Add Porto to day 1', ops: [{ op: 'add_stop', label: 'Add Porto' }] }
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [session] })
  api.mock('GET', '/api/chat-sessions/sess-1/messages', {
    body: [{ id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Here you go' }], proposal, proposal_status: 'pending', created_at: NOW }],
  })
  api.mock('GET', '/api/chat-messages/m1/preview', { body: emptyPreview([0]) })
  api.mock('POST', '/api/chat-messages/m1/confirm', {
    respond: () => {
      server.addStop('s2', 'd1', 1, 'p-porto')
      const proposal_applied = {
        op_indexes: [0],
        undo: [{ table: 'stops', id: 's2', base_version: 1, deleted: true, data: {} }],
        days: [{ day_id: 'd1', version: 1, lodging_id: null, stops: [{ id: 's1', version: 1 }, { id: 's2', version: 1 }] }],
      }
      return { message: { id: 'm1', role: 'assistant', content: [], proposal, proposal_status: 'confirmed', proposal_applied, created_at: NOW }, applied: 1, proposal_applied }
    },
  })
  await page.route('**/api/sync', (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    const { changes } = route.request().postDataJSON() as { changes: { table: string; id: string; data: { undo_with?: string[] } }[] }
    if (!changes.some((c) => c.data.undo_with)) return route.fallback()
    return route.fulfill({ status: 409, json: { results: changes.map((c) => ({ table: c.table, id: c.id, status: 'rejected', code: 'undo_has_content' })) } })
  })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const card = page.getByRole('region', { name: 'Assistant' }).getByRole('group', { name: 'Proposed changes' })
  await card.getByRole('button', { name: 'Confirm' }).click()
  const refused = page.waitForResponse((r) => r.url().includes('/api/sync') && r.request().method() === 'POST' && r.status() === 409, { timeout: SLOW })
  await card.getByRole('button', { name: 'Undo' }).click({ timeout: SLOW })
  await refused

  await expect(card.getByText('Not undone. Something was added or changed since.')).toBeVisible({ timeout: SLOW })
  await expect(page.getByRole('region', { name: 'Sync problems' })).toContainText('Nothing was removed.', { timeout: SLOW })
})

const storedMessage = (id: string, role: 'user' | 'assistant', text: string) => ({
  id, role, content: [{ type: 'text', text }], proposal: null, proposal_status: null, created_at: NOW,
})

test('assistant: a 409 keeps the working indicator and locks the input, then shows the stored reply and restores the text', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  let rejected = false
  let polls = 0
  await page.route(`**/api/trips/${TRIP_ID}/chat-sessions`, (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    // The other turn is still running at the first poll after the rejected send, finished at the next one.
    const running = rejected && polls++ === 0
    return route.fulfill({ json: [{ ...session, turn_running: running }] })
  })
  await page.route('**/api/chat-sessions/sess-1/messages', (route) => {
    if (route.request().method() === 'POST') {
      rejected = true
      return route.fulfill({ status: 409, json: { code: 'conflict', message: 'A reply is still being written in this chat. Please wait.' } })
    }
    return route.fulfill({ json: rejected ? [storedMessage('u1', 'user', 'first'), storedMessage('a1', 'assistant', 'Stored reply')] : [] })
  })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const chat = page.getByRole('region', { name: 'Assistant' })
  const input = chat.getByRole('textbox', { name: 'Message' })
  await input.fill('second message')
  await chat.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(chat.getByRole('img', { name: 'Still working on your last message…' })).toBeVisible()
  await expect(input).toBeDisabled()
  await expect(chat.getByRole('button', { name: 'Send', exact: true })).toBeDisabled()
  await expect(bubble(chat, 'Stored reply')).toBeVisible({ timeout: 15_000 })
  await expect(chat.getByRole('img', { name: /Thinking…|Still working/ })).toHaveCount(0)
  await expect(input).toHaveValue('second message')
  await expect(input).toBeEnabled()
  await expect(input).toBeFocused()
})

test('assistant: a turn that stays running past the recovery cap shows the busy error, restores the text and focuses the input', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  test.setTimeout(60_000) // cold page load on a busy machine; the clock steps below are cheap
  await page.clock.install() // the recovery waits (about 46 s in total) are fast-forwarded below, never waited for
  let rejected = false
  await page.route(`**/api/trips/${TRIP_ID}/chat-sessions`, (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({ json: [{ ...session, turn_running: rejected }] }) // the other turn never finishes
      : route.fallback(),
  )
  await page.route('**/api/chat-sessions/sess-1/messages', (route) => {
    if (route.request().method() === 'POST') {
      rejected = true
      return route.fulfill({ status: 409, json: { code: 'conflict', message: 'A reply is still being written in this chat. Please wait.' } })
    }
    return route.fulfill({ json: [] })
  })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const chat = page.getByRole('region', { name: 'Assistant' })
  const input = chat.getByRole('textbox', { name: 'Message' })
  await input.fill('second message')
  await chat.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(chat.getByRole('img', { name: 'Still working on your last message…' })).toBeVisible()
  await expect(input).toBeDisabled()

  // Each wait is armed only after the previous poll answered, so advance the fake clock step by step.
  const alert = chat.getByRole('alert')
  const deadline = Date.now() + 20_000
  while (!(await alert.isVisible()) && Date.now() < deadline) {
    await page.clock.fastForward(8_000)
    await page.waitForTimeout(50)
  }
  await expect(alert).toHaveText('Still answering the last message.')
  await expect(chat.getByRole('img', { name: /Thinking…|Still working/ })).toHaveCount(0)
  await expect(input).toHaveValue('second message')
  await expect(input).toBeEnabled()
  await expect(input).toBeFocused()
})

test('assistant: stored history ending with the user message shows the interrupted alert and restores the text', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [{ ...session, turn_running: false }] })
  let posts = 0
  await page.route('**/api/chat-sessions/sess-1/messages', async (route) => {
    if (route.request().method() === 'POST') {
      posts += 1
      if (posts === 1) return route.abort('connectionreset')
      // The resend reuses the stored question and streams a normal reply.
      return route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body: sse('text', { delta: 'Day 1 is planned.' }) + sse('done', { message_id: 'a1', limit_reached: false }),
      })
    }
    const history = [storedMessage('u1', 'user', 'Plan day 1'), storedMessage('a1', 'assistant', 'Day 1 is planned.')]
    await route.fulfill({ json: posts === 0 ? [] : posts === 1 ? history.slice(0, 1) : history })
  })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const chat = page.getByRole('region', { name: 'Assistant' })
  const input = chat.getByRole('textbox', { name: 'Message' })
  await input.fill('Plan day 1')
  await chat.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(chat.getByRole('alert')).toHaveText('The answer was interrupted. Send your message again.', { timeout: 15_000 })
  await expect(input).toHaveValue('Plan day 1')
  await expect(chat.getByRole('img', { name: /Thinking…|Still working/ })).toHaveCount(0)
  // The stored question stays visible; a resend reuses it server-side, so it shows once.
  await expect(bubble(chat, 'Plan day 1')).toHaveCount(1)

  // Sending again shows the reply, clears the alert and still has one 'Plan day 1' bubble.
  await chat.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(bubble(chat, 'Day 1 is planned.')).toBeVisible()
  await expect(chat.getByRole('alert')).toHaveCount(0)
  await expect(bubble(chat, 'Plan day 1')).toHaveCount(1)
})

test('assistant: opening the chat on a stored history that ends with the user message shows the alert and the text', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [{ ...session, turn_running: false }] })
  api.mock('GET', '/api/chat-sessions/sess-1/messages', { body: [storedMessage('u1', 'user', 'Plan day 1')] })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const chat = page.getByRole('region', { name: 'Assistant' })
  const input = chat.getByRole('textbox', { name: 'Message' })
  await expect(chat.getByRole('alert')).toHaveText('The answer was interrupted. Send your message again.')
  await expect(input).toHaveValue('Plan day 1')
  await expect(input).toBeFocused()
  await expect(bubble(chat, 'Plan day 1')).toHaveCount(1)
})

test('assistant: a send that cannot reach the server shows unreachable and gives the text back', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [] })
  await page.route(`**/api/trips/${TRIP_ID}/chat-sessions`, (route) =>
    route.request().method() === 'POST' ? route.abort('internetdisconnected') : route.fallback(),
  )

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const chat = page.getByRole('region', { name: 'Assistant' })
  const input = chat.getByRole('textbox', { name: 'Message' })
  await input.fill('Anything open late?')
  await chat.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(chat.getByRole('alert')).toHaveText('Could not reach the assistant.')
  await expect(input).toHaveValue('Anything open late?')
  await expect(bubble(chat, 'Anything open late?')).toHaveCount(0)
  await expect(chat.getByRole('img', { name: /Thinking…|Still working/ })).toHaveCount(0)
})

const sessionWith = (messages: unknown[]) => ({
  sessions: [session],
  messages,
})

test('assistant: tapping a day link closes the chat and opens that day at half height, a stop link opens its detail', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)
  server.addDay('d2', TRIP_ID, 1)
  server.addPlace('p-braga', 'Braga', -8.42, 41.55)
  server.addStop('s2', 'd2', 0, 'p-braga')
  await blockTiles(page)
  const stored = sessionWith([storedMessage('a1', 'assistant', 'Day 2 is relaxed, stop by Braga.')])
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: stored.sessions })
  api.mock('GET', '/api/chat-sessions/sess-1/messages', { body: stored.messages })
  await page.setViewportSize({ width: 390, height: 844 }) // the half detent exists on the phone layout only

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const chat = page.getByRole('region', { name: 'Assistant' })
  await chat.getByRole('button', { name: 'Open Day 2' }).click()
  await expect(page.getByRole('region', { name: 'Assistant' })).toHaveCount(0)
  const sheet = page.getByRole('region', { name: 'Day plan' })
  await expect(sheet).toHaveAttribute('data-snap', 'half')
  await expect(sheet.getByRole('list', { name: 'Timeline of Day 2' })).toBeVisible()
  await expect(sheet.getByText('Braga')).toBeVisible()

  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  await page.getByRole('region', { name: 'Assistant' }).getByRole('button', { name: 'Show Braga on its day' }).click()
  await expect(page.getByRole('region', { name: 'Assistant' })).toHaveCount(0)
  const detail = page.getByRole('region', { name: 'Stop details' })
  await expect(detail).toBeVisible()
  await expect(detail.getByRole('heading', { name: 'Braga' })).toBeVisible()
})

test('assistant: Copy puts the reply on the clipboard and shows Copied', async ({ page, context, api }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  api.signedIn()
  backend(api)
  await blockTiles(page)
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [session] })
  api.mock('GET', '/api/chat-sessions/sess-1/messages', {
    body: [storedMessage('u1', 'user', 'Tips?'), storedMessage('a1', 'assistant', 'Eat **pastel de nata** early.')],
  })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const chat = page.getByRole('region', { name: 'Assistant' })
  const copy = chat.getByRole('button', { name: 'Copy reply' })
  await expect(copy).toHaveText('Copy')
  await copy.click()
  await expect(copy).toHaveText('Copied')
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('Eat pastel de nata early.')
})

test('assistant: Try again resends the last question and shows the new reply', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [session] })
  api.mock('GET', '/api/chat-sessions/sess-1/messages', { body: [] })
  const bodies: string[] = []
  await page.route('**/api/chat-sessions/sess-1/messages', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    bodies.push(route.request().postData() ?? '')
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: sse('text', { delta: bodies.length === 1 ? 'First answer.' : 'Second answer.' }) + sse('done', { message_id: `m${bodies.length}`, limit_reached: false }),
    })
  })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const chat = page.getByRole('region', { name: 'Assistant' })
  await chat.getByRole('textbox', { name: 'Message' }).fill('Where to eat?')
  await chat.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(bubble(chat, 'First answer.')).toBeVisible()
  await chat.getByRole('button', { name: 'Try again' }).click()
  await expect(bubble(chat, 'Second answer.')).toBeVisible()
  expect(bodies).toHaveLength(2)
  expect(JSON.parse(bodies[1]).text).toBe('Where to eat?')
})

const placeReply = [
  storedMessage('u1', 'user', 'Coffee?'),
  {
    ...storedMessage('a1', 'assistant', 'Try Porto.'),
    places: [{ place_id: 'p-porto', name: 'Porto', category: 'cafe', lat: 41.15, lon: -8.61, opening_hours: 'Mo-Su 08:00-20:00' }],
  },
]

test('assistant: a viewer sees place cards without Add or Save buttons', async ({ page, api }) => {
  api.signedIn()
  const server = new FakeSyncServer({ trip: { ...trip, role: 'viewer' }, role: 'viewer' })
  server.addDay('d1', TRIP_ID, 0)
  server.addPlace('p-porto', 'Porto', -8.61, 41.15)
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', '/api/ai-settings', { body: { active_provider: 'anthropic', providers: providers('valid') } })
  await blockTiles(page)
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [session] })
  api.mock('GET', '/api/chat-sessions/sess-1/messages', { body: placeReply })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const chat = page.getByRole('region', { name: 'Assistant' })
  await expect(chat.getByRole('button', { name: 'Show Porto on the map' })).toBeVisible()
  await expect(chat.getByText('Mo-Su 08:00-20:00')).toBeVisible()
  await expect(chat.getByRole('button', { name: /^Add to day/ })).toHaveCount(0)
  await expect(chat.getByRole('button', { name: /to wishlist$/ })).toHaveCount(0)
})

test('assistant: offline with the sheet open disables Send and Save to wishlist goes through the outbox', async ({ page, context, api }) => {
  api.signedIn()
  const server = backend(api)
  await blockTiles(page)
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [session] })
  api.mock('GET', '/api/chat-sessions/sess-1/messages', { body: placeReply })
  // Playwright answers routed requests even when the context is offline; a real network would fail them.
  let offline = false
  await page.route('**/api/**', (route) => (offline ? route.abort('internetdisconnected') : route.fallback()))

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const chat = page.getByRole('region', { name: 'Assistant' })
  await expect(chat.getByRole('button', { name: 'Save Porto to wishlist' })).toBeVisible()
  await chat.getByRole('textbox', { name: 'Message' }).fill('Another question')
  await expect(chat.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()

  offline = true
  await context.setOffline(true)
  await expect(chat.getByText('You are offline. The assistant needs a connection.')).toBeVisible()
  await expect(chat.getByRole('button', { name: 'Send', exact: true })).toBeDisabled()
  await expect(chat.getByRole('button', { name: 'Add to day 1: Porto' })).toBeDisabled()
  expect(server.wishlist_items).toHaveLength(0)

  await chat.getByRole('button', { name: 'Save Porto to wishlist' }).click()
  await expect(chat.getByText('On the wishlist')).toBeVisible()
  expect(server.wishlist_items).toHaveLength(0)

  offline = false
  await context.setOffline(false)
  await expect.poll(() => server.wishlist_items.filter((i) => i.place_id === 'p-porto' && !i.deleted_at)).toHaveLength(1)
})

test('assistant: a failed history load shows the error and Try again loads the history', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [session] })
  let failing = true
  await page.route('**/api/chat-sessions/sess-1/messages', (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    return failing
      ? route.fulfill({ status: 500, json: { detail: 'boom' } })
      : route.fulfill({ json: [storedMessage('u1', 'user', 'Plan day 1'), storedMessage('a1', 'assistant', 'Day 1 is planned.')] })
  })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const chat = page.getByRole('region', { name: 'Assistant' })
  await expect(chat.getByRole('alert')).toHaveText('Could not load the conversation.')
  failing = false
  await chat.getByRole('button', { name: 'Try again' }).click()
  await expect(bubble(chat, 'Day 1 is planned.')).toBeVisible()
  await expect(chat.getByRole('alert')).toHaveCount(0)
})

test('assistant: a reply that ends cut off shows the cut-off note', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [session] })
  api.mock('GET', '/api/chat-sessions/sess-1/messages', { body: [] })
  await page.route('**/api/chat-sessions/sess-1/messages', (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          body: sse('text', { delta: 'A long answer that stops mid' }) + sse('done', { message_id: 'm1', limit_reached: false, cut_off: true, places: [], travel_results: [] }),
        })
      : route.fallback(),
  )

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const chat = page.getByRole('region', { name: 'Assistant' })
  await chat.getByRole('textbox', { name: 'Message' }).fill('Tell me everything')
  await chat.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(chat.getByText('This answer was cut off. Ask it to continue.')).toBeVisible()
  await expect(bubble(chat, 'A long answer that stops mid')).toBeVisible()
})

test('assistant: a reply with no text shows the no-reply error, also when it is only whitespace', async ({ page, api }) => {
  api.signedIn()
  backend(api)
  await blockTiles(page)
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [session] })
  api.mock('GET', '/api/chat-sessions/sess-1/messages', { body: [] })
  const replies = [
    sse('done', { message_id: 'm1', limit_reached: false, places: [], travel_results: [] }),
    sse('text', { delta: ' \n  ' }) + sse('done', { message_id: 'm2', limit_reached: false, places: [], travel_results: [] }),
  ]
  await page.route('**/api/chat-sessions/sess-1/messages', (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({ status: 200, contentType: 'text/event-stream', body: replies.shift() ?? '' })
      : route.fallback(),
  )

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const chat = page.getByRole('region', { name: 'Assistant' })
  for (const question of ['First question', 'Second question']) {
    await chat.getByRole('textbox', { name: 'Message' }).fill(question)
    await chat.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(chat.getByRole('alert')).toHaveText('The assistant sent no reply. Try again or rephrase.')
    await expect(bubble(chat, question)).toBeVisible()
    // Neither a reply without text nor a whitespace-only one leaves an assistant bubble.
    await expect(chat.getByRole('button', { name: 'Copy reply' })).toHaveCount(0)
  }
})

test('assistant: a stay-shrink card names the photos and note that go before Confirm', async ({ page, api }) => {
  api.signedIn()
  const server = backend(api)
  await blockTiles(page)
  server.addStay('s1', TRIP_ID, 0, 'p-porto', 3)
  server.addDay('d2', TRIP_ID, 1, 's1')
  server.addDay('d3', TRIP_ID, 2, 's1')
  server.addDay('d4', TRIP_ID, 3, 's1')
  server.journal_entries.push({
    id: 'j1', version: 1, day_id: 'd4', author_user_id: 'u1', text: 'Sunset at the harbour',
    created_at: NOW, updated_at: NOW, deleted_at: null,
  })
  await page.route(/\/api\/trips\/[^/]+\/days\/([^/]+)\/photos$/, (route) =>
    route.fulfill({ json: route.request().url().endsWith('/d4/photos') ? [{ id: 'ph1', day_id: 'd4' }, { id: 'ph2', day_id: 'd4' }] : [] }),
  )
  api.mock('GET', `/api/trips/${TRIP_ID}/track-days`, { body: { day_ids: [] } })
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { body: [session] })
  const proposal = {
    summary: 'Shorter Porto',
    ops: [{ op: 'set_stay_nights', label: 'Change Porto from 3 to 2 nights', code: 'set_stay_nights_shrinks', params: { name: 'Porto', old: 3, new: 2 }, stay_id: 's1' }],
  }
  api.mock('GET', '/api/chat-messages/m1/preview', { body: emptyPreview([0]) })
  api.mock('GET', '/api/chat-sessions/sess-1/messages', {
    body: [
      storedMessage('u1', 'user', 'Make Porto shorter'),
      { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Porto could be two nights.' }], proposal, proposal_status: 'pending', created_at: NOW },
    ],
  })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const card = page.getByRole('region', { name: 'Assistant' }).getByRole('group', { name: 'Proposed changes' })
  await expect(card.getByText('Change Porto from 3 to 2 nights')).toBeVisible()
  await expect(card).toContainText('This also removes 1 journal note and 2 photos.')
  await expect(card.getByRole('button', { name: 'Confirm' })).toBeVisible()
})
