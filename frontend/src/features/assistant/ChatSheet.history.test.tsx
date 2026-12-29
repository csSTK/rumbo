import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatSheet } from './ChatSheet'
import { liveStream, stubApi } from './testUtil'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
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

function renderSheet() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ChatSheet tripId={TRIP} canConfirm onClose={() => {}} />
    </QueryClientProvider>,
  )
}

describe('ChatSheet history', () => {
  it('loads the sessions again before sending after a failed load and uses the existing session', async () => {
    let listCalls = 0
    const live = liveStream()
    const calls = stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => (++listCalls === 1 ? json({ code: 'x', message: 'x' }, 502) : json([mk('s1', '2026-11-09T10:00:00Z')])),
      'GET /api/chat-sessions/s1/messages': () => json([msg('u', 'user', 'Earlier question')]),
      [`POST /api/trips/${TRIP}/chat-sessions`]: () => json(mk('new', 'y'), 201),
      'POST /api/chat-sessions/s1/messages': () => live.response,
    })
    renderSheet()
    const box = await screen.findByRole('textbox', { name: 'Message' })
    await waitFor(() => expect(box).toBeEnabled())
    await userEvent.type(box, 'hello')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(calls.some((c) => c.key === 'POST /api/chat-sessions/s1/messages')).toBe(true))
    expect(calls.some((c) => c.key === `POST /api/trips/${TRIP}/chat-sessions`)).toBe(false)
    live.close()
  })

  it('a double submit during a slow reload sends once', async () => {
    let listCalls = 0
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const live = liveStream()
    const calls = stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: async () => {
        if (++listCalls === 1) return json({ code: 'x', message: 'x' }, 502)
        await gate
        return json([mk('s1', '2026-11-09T10:00:00Z')])
      },
      'GET /api/chat-sessions/s1/messages': () => json([]),
      'POST /api/chat-sessions/s1/messages': () => live.response,
    })
    renderSheet()
    const box = await screen.findByRole('textbox', { name: 'Message' })
    await waitFor(() => expect(box).toBeEnabled())
    await userEvent.type(box, 'hello')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    await userEvent.type(box, '{Enter}')
    release()
    await waitFor(() => expect(calls.filter((c) => c.key === 'POST /api/chat-sessions/s1/messages').length).toBe(1))
    expect(calls.filter((c) => c.key === `POST /api/trips/${TRIP}/chat-sessions`).length).toBe(0)
    live.close()
  })

  it('a failed messages load is retried before sending', async () => {
    let msgCalls = 0
    const live = liveStream()
    const calls = stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([mk('s1', '2026-11-09T10:00:00Z')]),
      'GET /api/chat-sessions/s1/messages': () => (++msgCalls === 1 ? json({ code: 'x', message: 'x' }, 502) : json([msg('u', 'user', 'Earlier question')])),
      'POST /api/chat-sessions/s1/messages': () => live.response,
    })
    renderSheet()
    const box = await screen.findByRole('textbox', { name: 'Message' })
    await waitFor(() => expect(box).toBeEnabled())
    await userEvent.type(box, 'hello')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByText('Earlier question')).toBeInTheDocument()
    await waitFor(() => expect(calls.some((c) => c.key === 'POST /api/chat-sessions/s1/messages')).toBe(true))
    live.close()
  })

  it('Try again reruns a failed load', async () => {
    let listCalls = 0
    stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => (++listCalls === 1 ? json({ code: 'x', message: 'x' }, 502) : json([mk('s1', '2026-11-09T10:00:00Z')])),
      'GET /api/chat-sessions/s1/messages': () => json([msg('u', 'user', 'Earlier question')]),
    })
    renderSheet()
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Earlier question')).toBeInTheDocument()
  })

  it('Try again moves focus to the composer and shows the loading status', async () => {
    let listCalls = 0
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: async () => {
        if (++listCalls === 1) return json({ code: 'x', message: 'x' }, 502)
        await gate
        return json([])
      },
    })
    renderSheet()
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus()
    expect(screen.getByText('Loading the conversation…')).toBeInTheDocument()
    release()
    await waitFor(() => expect(screen.queryByText('Loading the conversation…')).not.toBeInTheDocument())
  })

  it('a failed clear after a failed load keeps the history Try again', async () => {
    stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([mk('s1', '2026-11-09T10:00:00Z')]),
      'GET /api/chat-sessions/s1/messages': () => json({ code: 'x', message: 'x' }, 502),
      'DELETE /api/chat-sessions/s1': () => json({ code: 'x', message: 'x' }, 500),
    })
    renderSheet()
    await screen.findByRole('button', { name: 'Try again' })
    await userEvent.click(screen.getByRole('button', { name: 'Clear chat' }))
    await userEvent.click(screen.getByRole('button', { name: 'Delete conversation' }))
    await screen.findByText('Could not delete the conversation.')
    // The history is still not loaded: the Try again keeps reloading it after another error.
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })

  it('does not create a session while the sessions list still fails', async () => {
    const calls = stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => json({ code: 'x', message: 'x' }, 502),
      [`POST /api/trips/${TRIP}/chat-sessions`]: () => json(mk('new', 'y'), 201),
    })
    renderSheet()
    const box = await screen.findByRole('textbox', { name: 'Message' })
    await waitFor(() => expect(box).toBeEnabled())
    await userEvent.type(box, 'hello')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(calls.filter((c) => c.key === `GET /api/trips/${TRIP}/chat-sessions`).length).toBe(2))
    expect(calls.some((c) => c.key === `POST /api/trips/${TRIP}/chat-sessions`)).toBe(false)
  })

  it('retries the load when the device comes back online', async () => {
    let listCalls = 0
    stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => (++listCalls === 1 ? json({ code: 'x', message: 'x' }, 502) : json([mk('s1', '2026-11-09T10:00:00Z')])),
      'GET /api/chat-sessions/s1/messages': () => json([msg('u', 'user', 'Earlier question')]),
    })
    renderSheet()
    await screen.findByRole('textbox', { name: 'Message' })
    await waitFor(() => expect(listCalls).toBe(1))
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    act(() => {
      window.dispatchEvent(new Event('offline'))
    })
    onLine.mockReturnValue(true)
    act(() => {
      window.dispatchEvent(new Event('online'))
    })
    expect(await screen.findByText('Earlier question')).toBeInTheDocument()
  })

  it('Clear chat deletes every session of the trip', async () => {
    const calls = stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([mk('s1', '2026-11-09T10:00:00Z'), mk('s0', '2026-11-01T10:00:00Z')]),
      'GET /api/chat-sessions/s1/messages': () => json([msg('u', 'user', 'Plan day 1')]),
      'DELETE /api/chat-sessions/s1': () => new Response(null, { status: 204 }),
      'DELETE /api/chat-sessions/s0': () => new Response(null, { status: 204 }),
    })
    renderSheet()
    await screen.findByText('Plan day 1')
    await userEvent.click(screen.getByRole('button', { name: 'Clear chat' }))
    await userEvent.click(screen.getByRole('button', { name: 'Delete conversation' }))
    await waitFor(() => expect(calls.some((c) => c.key === 'DELETE /api/chat-sessions/s0')).toBe(true))
    expect(calls.some((c) => c.key === 'DELETE /api/chat-sessions/s1')).toBe(true)
  })
})
