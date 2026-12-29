import { expect, test } from './fixtures/api'
import { blockTiles } from './fixtures/phone'
import { FakeSyncServer, serveSync } from './fixtures/syncServer'

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const NOW = '2026-11-09T10:00:00Z'
const trip = {
  id: TRIP_ID, title: 'Lisbon weekend', start_date: null, end_date: null, travel_style: 'city_trip',
  vehicle_profile: null as string | null, max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1, created_at: NOW, updated_at: NOW, role: 'owner',
}
const session = (id: string, title: string, at: string) => ({ id, trip_id: TRIP_ID, title, created_at: at, last_message_at: at })
const message = (id: string, text: string) => ({
  id, role: 'assistant', content: [{ type: 'text', text }], proposal: null, proposal_status: null, created_at: NOW,
})

test('phone: open the chat list, switch chats and go back', async ({ page, api }) => {
  api.signedIn()
  await blockTiles(page)
  const server = new FakeSyncServer({ trip, role: 'owner' })
  server.addDay('d1', TRIP_ID, 0)
  serveSync(api, server)
  api.mock('GET', '/api/ai-settings', {
    body: { active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid', hint: null, base_url: null, model: null }] },
  })
  await page.route(`**/api/trips/${TRIP_ID}/feasibility`, (route) => route.fulfill({ json: [] }))
  api.mock('GET', `/api/trips/${TRIP_ID}/chat-sessions`, {
    body: [session('c1', 'Food', '2026-11-09T10:00:00Z'), session('c2', 'Route', '2026-11-01T10:00:00Z')],
  })
  api.mock('GET', '/api/chat-sessions/c1/messages', { body: [message('a1', 'Food answer')] })
  api.mock('GET', '/api/chat-sessions/c2/messages', { body: [message('a2', 'Route answer')] })

  await page.goto(`/trips/${TRIP_ID}`)
  await page.getByRole('button', { name: 'Ask the assistant' }).tap()
  const chat = page.getByRole('region', { name: 'Assistant' })
  const list = chat.getByRole('list', { name: 'Chats' })
  const opener = chat.getByRole('button', { name: 'Your chats' })
  await expect(chat.getByText('Food answer')).toBeVisible()

  await opener.tap()
  await expect(list).toBeVisible()
  await expect(chat.getByText('Food answer')).toBeHidden()
  // The menu of a row with another row below it lies above that row.
  await list.getByRole('button', { name: 'More for Food' }).tap()
  await chat.getByRole('menuitem', { name: 'Delete' }).tap()
  await chat.getByRole('button', { name: 'Cancel' }).tap()
  await list.getByRole('button', { name: /^Route/ }).tap()
  await expect(list).toHaveCount(0)
  await expect(chat.getByText('Route answer')).toBeVisible()

  // The back control, then browser back, close the list first.
  await opener.tap()
  await chat.getByRole('button', { name: 'Back to chat' }).tap()
  await expect(list).toHaveCount(0)
  await expect(opener).toBeFocused()
  await opener.tap()
  await expect(list).toBeVisible()
  await page.goBack()
  await expect(list).toHaveCount(0)
  await expect(chat.getByText('Route answer')).toBeVisible()
  await page.goBack()
  await expect(chat).toBeHidden()
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP_ID}$`))
})
