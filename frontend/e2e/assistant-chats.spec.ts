import { expect, test } from './fixtures/api'
import { blockTiles } from './fixtures/phone'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: null, end_date: null, travel_style: 'road_trip',
  vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}
const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
const message = (id: string, role: 'user' | 'assistant', text: string) => ({
  id, role, content: [{ type: 'text', text }], proposal: null, proposal_status: null, created_at: NOW,
})

test('assistant: create, switch, rename and delete with two chats', async ({ page, api }) => {
  api.signedIn()
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  serveSync(api, server)
  api.mock('GET', `/api/trips/${TRIP_ID}/feasibility`, { body: [] })
  api.mock('GET', '/api/ai-settings', {
    body: { active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid', hint: null, base_url: null, model: null }] },
  })
  await blockTiles(page)

  // A chat server that keeps state: the title comes from the first message, like the real one.
  const chats = [{ id: 'c1', trip_id: TRIP_ID, title: 'Packing', created_at: NOW, last_message_at: NOW }]
  const history: Record<string, ReturnType<typeof message>[]> = { c1: [message('a1', 'assistant', 'Take a raincoat.')] }
  const deleted: string[] = []
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, { respond: () => chats })
  api.mock('POST', `/api/trips/${TRIP_ID}/chat-sessions`, {
    status: 201,
    respond: () => {
      const chat = { id: 'c2', trip_id: TRIP_ID, title: null as unknown as string, created_at: NOW, last_message_at: '2026-11-10T10:00:00Z' }
      chats.push(chat)
      history.c2 = []
      return chat
    },
  })
  await page.route('**/api/chat-sessions/**', async (route) => {
    const request = route.request()
    const [, id, messages] = /chat-sessions\/([^/]+)(\/messages)?$/.exec(new URL(request.url()).pathname)!
    const chat = chats.find((c) => c.id === id)!
    if (request.method() === 'GET') return route.fulfill({ json: history[id!] })
    if (request.method() === 'POST' && messages) {
      const { text } = request.postDataJSON() as { text: string }
      chat.title = text
      history[id!]!.push(message('u2', 'user', text), message('a2', 'assistant', 'Try the market.'))
      return route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body: sse('text', { delta: 'Try the market.' }) + sse('done', { message_id: 'a2', limit_reached: false }),
      })
    }
    if (request.method() === 'PATCH') {
      chat.title = (request.postDataJSON() as { title: string }).title
      return route.fulfill({ json: chat })
    }
    deleted.push(id!)
    chats.splice(chats.indexOf(chat), 1)
    return route.fulfill({ status: 204 })
  })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).click()
  const chat = page.getByRole('region', { name: 'Assistant' })
  const box = chat.getByRole('textbox', { name: 'Message' })
  const list = chat.getByRole('list', { name: 'Chats' })
  await expect(chat.getByText('Take a raincoat.')).toBeVisible()

  // Create
  await chat.getByRole('button', { name: 'New chat' }).click()
  await expect(chat.getByText('Take a raincoat.')).toHaveCount(0)
  await expect(chat.getByRole('group', { name: 'Suggestions' })).toBeVisible()
  await expect(box).toBeFocused()
  await box.fill('Where to eat?')
  await chat.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(chat.getByText('Try the market.').first()).toBeVisible()

  // Switch
  await chat.getByRole('button', { name: 'Your chats' }).click()
  await expect(list.getByRole('listitem')).toHaveCount(2)
  await expect(list.getByRole('listitem').first()).toContainText('Where to eat?')
  await expect(list.getByRole('button', { name: /^Where to eat\?/ })).toHaveAttribute('aria-current', 'true')
  await list.getByRole('button', { name: /^Packing/ }).click()
  await expect(chat.getByText('Take a raincoat.')).toBeVisible()
  await expect(chat.getByText('Try the market.')).toHaveCount(0)
  await expect(box).toBeFocused()

  // Rename
  await chat.getByRole('button', { name: 'Your chats' }).click()
  // The menu of a row with another row below it lies above that row.
  await list.getByRole('button', { name: 'More for Where to eat?' }).click()
  await chat.getByRole('menuitem', { name: 'Rename' }).click()
  await chat.getByRole('button', { name: 'Cancel' }).click()
  await list.getByRole('button', { name: 'More for Packing' }).click()
  await chat.getByRole('menuitem', { name: 'Rename' }).click()
  await chat.getByRole('textbox', { name: 'Chat name' }).fill('Gear')
  await chat.getByRole('button', { name: 'Save' }).click()
  await expect(list.getByRole('button', { name: /^Gear/ })).toBeVisible()

  // Delete the open chat: the other one takes over
  await list.getByRole('button', { name: 'More for Gear' }).click()
  await chat.getByRole('menuitem', { name: 'Delete' }).click()
  await chat.getByRole('group', { name: 'Delete “Gear”?' }).getByRole('button', { name: 'Delete chat' }).click()
  await expect(list.getByRole('listitem')).toHaveCount(1)
  await expect(list.getByRole('button', { name: /^Where to eat\?/ })).toHaveAttribute('aria-current', 'true')
  expect(deleted).toEqual(['c1'])
  await page.keyboard.press('Escape')
  await expect(list).toHaveCount(0)
  await expect(chat.getByRole('button', { name: 'Your chats' })).toBeFocused()
  await expect(chat.getByText('Try the market.').first()).toBeVisible()
})
