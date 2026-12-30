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
