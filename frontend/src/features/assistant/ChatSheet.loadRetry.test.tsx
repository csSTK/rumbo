import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { i18n } from '../../shared/i18n'
import { ChatSheet } from './ChatSheet'
import { stubApi } from './testUtil'

afterEach(() => {
  vi.unstubAllGlobals()
})

const TRIP = 'trip-1'
const mk = (id: string, at: string) => ({ id, trip_id: TRIP, title: null, created_at: 'x', last_message_at: at })
const json = (b: unknown, status = 200) => Response.json(b, { status })
const msg = (id: string, role: string, text: string) => ({
  id,
  role,
  content: [{ type: 'text', text }],
  proposal: null,
  proposal_status: null,
  created_at: 'x',
})

async function renderSheet(language: 'en' | 'de' = 'en') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return renderWithI18n(
    <QueryClientProvider client={client}>
      <ChatSheet tripId={TRIP} canConfirm onClose={() => {}} />
    </QueryClientProvider>,
    { language },
  )
}

describe('ChatSheet history load Retry', () => {
  it('keeps the history Retry after another error replaces the load error', async () => {
    let msgCalls = 0
    const calls = stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([mk('s1', '2026-11-09T10:00:00Z')]),
      'GET /api/chat-sessions/s1/messages': () => (++msgCalls === 1 ? json({ code: 'x', message: 'x' }, 502) : json([msg('u', 'user', 'Earlier question')])),
      'DELETE /api/chat-sessions/s1': () => json({ code: 'x', message: 'x' }, 500),
    })
    await renderSheet()
    await screen.findByRole('button', { name: 'Try again' })
    await userEvent.click(screen.getByRole('button', { name: 'Clear chat' }))
    await userEvent.click(screen.getByRole('button', { name: 'Delete conversation' }))
    await screen.findByText('Could not delete the conversation.')
    // The history is still not loaded, so the Retry still reloads it (not a plain send-retry).
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Earlier question')).toBeInTheDocument()
    expect(calls.filter((c) => c.key === 'GET /api/chat-sessions/s1/messages').length).toBe(2)
  })

  it('keeps the history Retry and reloads it after the language changes', async () => {
    let listCalls = 0
    stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => (++listCalls === 1 ? json({ code: 'x', message: 'x' }, 502) : json([mk('s1', '2026-11-09T10:00:00Z')])),
      'GET /api/chat-sessions/s1/messages': () => json({ code: 'x', message: 'x' }, 502),
    })
    await renderSheet()
    await screen.findByRole('button', { name: 'Try again' })
    await i18n.changeLanguage('de')
    await userEvent.click(await screen.findByRole('button', { name: 'Nochmal versuchen' }))
    await waitFor(() => expect(listCalls).toBe(2))
  })
})
