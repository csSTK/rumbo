import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { ChatSheet, RECOVERY } from './ChatSheet'
import { stubApi } from './testUtil'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('ChatSheet in German', () => {
  it('shows German labels and the confirm/reject buttons of a pending proposal', async () => {
    stubApi({
      'GET /api/trips/trip-1/chat-sessions': () =>
        Response.json([{ id: 's1', trip_id: 'trip-1', title: null, created_at: 'x', last_message_at: '2026-11-09T10:00:00Z' }]),
      'GET /api/chat-sessions/s1/messages': () =>
        Response.json([
          {
            id: 'a',
            role: 'assistant',
            content: [{ type: 'text', text: 'ok' }],
            proposal: { summary: 'Sintra hinzufügen', ops: [{ op: 'add_stop', label: 'Sintra' }] },
            proposal_status: 'pending',
            created_at: 'x',
          },
        ]),
    })
    await renderWithI18n(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ChatSheet tripId="trip-1" canConfirm onClose={() => {}} />
      </QueryClientProvider>,
      { language: 'de' },
    )
    expect(await screen.findByRole('heading', { name: 'Assistent' })).toBeInTheDocument()
    expect(await screen.findByRole('textbox', { name: 'Nachricht' })).toHaveAttribute('placeholder', 'Frag den Assistenten')
    expect(screen.getByRole('button', { name: 'Assistent schließen' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Senden' })).toBeInTheDocument()
    expect(await screen.findByRole('group', { name: 'Vorgeschlagene Änderungen' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Bestätigen' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Ablehnen' })).toBeInTheDocument()
  })
  it('shows the catalog text of an error code before streaming', async () => {
    stubApi({
      'GET /api/trips/trip-1/chat-sessions': () =>
        Response.json([{ id: 's1', trip_id: 'trip-1', title: null, created_at: 'x', last_message_at: '2026-11-09T10:00:00Z' }]),
      'GET /api/chat-sessions/s1/messages': () => Response.json([]),
      'POST /api/chat-sessions/s1/messages': () =>
        Response.json({ code: 'AI_DAILY_LIMIT', message: 'Daily limit reached.' }, { status: 429 }),
    })
    await renderWithI18n(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ChatSheet tripId="trip-1" canConfirm onClose={() => {}} />
      </QueryClientProvider>,
      { language: 'de' },
    )
    const box = await screen.findByRole('textbox', { name: 'Nachricht' })
    await waitFor(() => expect(box).toBeEnabled())
    await userEvent.type(box, 'hallo')
    await userEvent.click(screen.getByRole('button', { name: 'Senden' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Das Tageslimit für diese KI-Funktion ist erreicht.')
  })
  it('shows the German text when a turn is already running (409)', async () => {
    RECOVERY.delays = [5, 5]
    stubApi({
      'GET /api/trips/trip-1/chat-sessions': () =>
        Response.json([{ id: 's1', trip_id: 'trip-1', title: null, created_at: 'x', last_message_at: '2026-11-09T10:00:00Z', turn_running: true }]),
      'GET /api/chat-sessions/s1/messages': () => Response.json([]),
      'POST /api/chat-sessions/s1/messages': () =>
        Response.json({ code: 'conflict', message: 'A reply is still being written in this chat. Please wait.' }, { status: 409 }),
    })
    await renderWithI18n(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ChatSheet tripId="trip-1" canConfirm onClose={() => {}} />
      </QueryClientProvider>,
      { language: 'de' },
    )
    const box = await screen.findByRole('textbox', { name: 'Nachricht' })
    await waitFor(() => expect(box).toBeEnabled())
    await userEvent.type(box, 'hallo')
    await userEvent.click(screen.getByRole('button', { name: 'Senden' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Der Assistent antwortet noch auf deine letzte Nachricht.')
  })
})
