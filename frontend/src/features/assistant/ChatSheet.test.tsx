import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { syncEngine } from '../../shared/offline/instance'
import { ChatSheet } from './ChatSheet'
import { liveStream, sse, stubApi } from './testUtil'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const TRIP = 'trip-1'
const session = { id: 's1', trip_id: TRIP, title: null, created_at: 'x', last_message_at: '2026-11-09T10:00:00Z' }
const json = (b: unknown, status = 200) => Response.json(b, { status })
const msg = (over: Record<string, unknown>) => ({
  id: 'm',
  role: 'assistant',
  content: [{ type: 'text', text: 'hi' }],
  proposal: null,
  proposal_status: null,
  created_at: 'x',
  ...over,
})
const proposal = {
  summary: 'Add a stop in Sintra',
  ops: [
    { op: 'add_stop', label: 'Add Sintra to day 1' },
    { op: 'remove_stop', label: 'Remove Cascais' },
  ],
}

function renderSheet(props: { canConfirm?: boolean; onClose?: () => void; view?: { day_id?: string } } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ChatSheet tripId={TRIP} canConfirm={props.canConfirm ?? true} view={props.view} onClose={props.onClose ?? (() => {})} />
    </QueryClientProvider>,
  )
}

const send = async (text: string) => {
  const box = await screen.findByRole('textbox', { name: 'Message' })
  await waitFor(() => expect(box).toBeEnabled())
  await userEvent.type(box, text)
  await userEvent.click(screen.getByRole('button', { name: 'Send' }))
}

describe('ChatSheet', () => {
  it('loads the existing conversation', async () => {
    stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
      'GET /api/chat-sessions/s1/messages': () =>
        json([msg({ id: 'u', role: 'user', content: [{ type: 'text', text: 'Plan day 1' }] }), msg({ id: 'a', content: [{ type: 'text', text: 'Sure thing' }] }), msg({ id: 't', role: 'tool', content: [{ type: 'tool_result' }] })]),
    })
    renderSheet()
    expect(await screen.findByText('Plan day 1')).toBeInTheDocument()
    expect(screen.getByText('Sure thing')).toBeInTheDocument()
  })

  it('streams the reply into the list and sends the view and csrf header', async () => {
    document.cookie = 'rumbo_csrf=tok'
    const live = liveStream()
    const calls = stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([]),
      [`POST /api/trips/${TRIP}/chat-sessions`]: () => json(session, 201),
      'POST /api/chat-sessions/s1/messages': () => live.response,
    })
    renderSheet({ view: { day_id: 'd1' } })
    await send('Where to eat?')
    expect(await screen.findByText('Where to eat?')).toBeInTheDocument()

    live.push('text', { delta: 'Try ' })
    expect(await screen.findByText('Try')).toBeInTheDocument()
    live.push('tool', { id: 't1', name: 'search_places', status: 'running' })
    expect(await screen.findByText(/Searching places/)).toBeInTheDocument()
    live.push('text', { delta: 'Porto.' })
    expect(await screen.findByText('Try Porto.')).toBeInTheDocument()

    const post = calls.find((c) => c.key === 'POST /api/chat-sessions/s1/messages')!
    expect(JSON.parse(post.init!.body as string)).toEqual({ text: 'Where to eat?', view: { day_id: 'd1' } })
    expect(new Headers(post.init!.headers).get('X-CSRF-Token')).toBe('tok')

    live.push('done', { message_id: 'a1', limit_reached: false })
    live.close()
    // The stream is over: typing again re-enables Send.
    await userEvent.type(screen.getByRole('textbox', { name: 'Message' }), 'more')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled())
    expect(screen.queryByText(/Searching places/)).not.toBeInTheDocument()
  })

  it('announces the finished reply politely once, not every delta', async () => {
    const live = liveStream()
    stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
      'GET /api/chat-sessions/s1/messages': () => json([]),
      'POST /api/chat-sessions/s1/messages': () => live.response,
    })
    renderSheet()
    await send('hello')
    const status = await screen.findByRole('status')
    expect(status).toHaveAttribute('aria-live', 'polite')
    live.push('text', { delta: 'Part one. ' })
    live.push('text', { delta: 'Part two.' })
    await screen.findByText('Part one. Part two.')
    expect(status).toHaveTextContent('')
    live.push('done', { message_id: 'a1', limit_reached: false })
    live.close()
    await waitFor(() => expect(status).toHaveTextContent('Part one. Part two.'))
  })

  it('shows a proposal card; Confirm applies it and refreshes the trip data', async () => {
    const live = liveStream()
    const syncNow = vi.spyOn(syncEngine, 'syncNow').mockResolvedValue(undefined as never)
    const calls = stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
      'GET /api/chat-sessions/s1/messages': () => json([]),
      'POST /api/chat-sessions/s1/messages': () => live.response,
      'POST /api/chat-messages/a1/confirm': () => json({ message: msg({ id: 'a1', proposal, proposal_status: 'confirmed' }), applied: 2 }),
    })
    renderSheet()
    await send('add sintra')
    live.push('proposal', { message_id: 'a1', ...proposal, status: 'pending' })
    live.push('done', { message_id: 'a1', limit_reached: false })
    live.close()

    const card = await screen.findByRole('group', { name: 'Proposed changes' })
    expect(within(card).getByText('Add a stop in Sintra')).toBeInTheDocument()
    expect(within(card).getByText('Add Sintra to day 1')).toBeInTheDocument()
    expect(within(card).getByText('Remove Cascais')).toBeInTheDocument()

    await userEvent.click(within(card).getByRole('button', { name: 'Confirm' }))
    expect(await within(card).findByText('Applied')).toBeInTheDocument()
    expect(within(card).queryByRole('button', { name: 'Confirm' })).not.toBeInTheDocument()
    expect(calls.some((c) => c.key === 'POST /api/chat-messages/a1/confirm')).toBe(true)
    expect(syncNow).toHaveBeenCalled()
  })

  it('Reject marks the proposal as rejected', async () => {
    stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
      'GET /api/chat-sessions/s1/messages': () => json([msg({ id: 'a1', proposal, proposal_status: 'pending' })]),
      'POST /api/chat-messages/a1/reject': () => json(msg({ id: 'a1', proposal, proposal_status: 'rejected' })),
    })
    renderSheet()
    await userEvent.click(await screen.findByRole('button', { name: 'Reject' }))
    expect(await screen.findByText('Rejected')).toBeInTheDocument()
  })

  it('tells the user when a proposal no longer fits (409)', async () => {
    stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
      'GET /api/chat-sessions/s1/messages': () => json([msg({ id: 'a1', proposal, proposal_status: 'pending' })]),
      'POST /api/chat-messages/a1/confirm': () => json({ code: 'conflict', message: 'The trip changed.' }, 409),
    })
    renderSheet()
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The trip changed.')
  })

  it('viewers see the card read-only, without Confirm', async () => {
    stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
      'GET /api/chat-sessions/s1/messages': () => json([msg({ id: 'a1', proposal, proposal_status: 'pending' })]),
    })
    renderSheet({ canConfirm: false })
    expect(await screen.findByText('Add Sintra to day 1')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Confirm' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reject' })).not.toBeInTheDocument()
  })

  it.each([
    [429, 'AI_DAILY_LIMIT', 'Daily AI limit reached.', 'Daily limit for this AI feature reached. Try again tomorrow.'],
    [403, 'AI_KEY_REQUIRED', 'Add an API key first.', 'Add your API key in the AI settings to use this feature.'],
  ])('shows the catalog text for %s before streaming', async (status, code, message, shown) => {
    stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
      'GET /api/chat-sessions/s1/messages': () => json([]),
      'POST /api/chat-sessions/s1/messages': () => json({ code, message }, status),
    })
    renderSheet()
    await send('hi')
    expect(await screen.findByRole('alert')).toHaveTextContent(shown)
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
  })

  it('shows an error event from the stream', async () => {
    stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
      'GET /api/chat-sessions/s1/messages': () => json([]),
      'POST /api/chat-sessions/s1/messages': () =>
        new Response(sse('error', { code: 'AI_KEY_INVALID', message: 'The provider rejected your API key.' }), { status: 200 }),
    })
    renderSheet()
    await send('hi')
    expect(await screen.findByRole('alert')).toHaveTextContent('The provider rejected your API key.')
  })

  it('shows the catalog text when the chat was deleted during a reply', async () => {
    stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
      'GET /api/chat-sessions/s1/messages': () => json([]),
      'POST /api/chat-sessions/s1/messages': () =>
        new Response(sse('error', { code: 'CHAT_SESSION_GONE', message: 'Session removed.' }), { status: 200 }),
    })
    renderSheet()
    await send('hi')
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('This chat was deleted.')
    expect(alert).not.toHaveTextContent('Session removed.')
  })

  it('shows the catalog text when the answer was cut off at the token limit', async () => {
    stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
      'GET /api/chat-sessions/s1/messages': () => json([]),
      'POST /api/chat-sessions/s1/messages': () =>
        new Response(sse('error', { code: 'AI_OUTPUT_TRUNCATED', message: 'Server text.' }), { status: 200 }),
    })
    renderSheet()
    await send('hi')
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('The answer was cut off. Try a shorter request.')
    expect(alert).not.toHaveTextContent('Server text.')
  })

  it('shows Still answering the last message when a turn is already running (409)', async () => {
    stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
      'GET /api/chat-sessions/s1/messages': () => json([]),
      'POST /api/chat-sessions/s1/messages': () =>
        json({ code: 'conflict', message: 'A reply is still being written in this chat. Please wait.' }, 409),
    })
    renderSheet()
    await send('second message')
    expect(await screen.findByRole('alert')).toHaveTextContent('Still answering the last message')
    // The message is not lost: it goes back into the input so it can be sent again.
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('second message')
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
  })

  it('disables Send while a reply streams', async () => {
    const live = liveStream()
    stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
      'GET /api/chat-sessions/s1/messages': () => json([]),
      'POST /api/chat-sessions/s1/messages': () => live.response,
    })
    renderSheet()
    await send('first')
    await screen.findByText('first')
    await userEvent.type(screen.getByRole('textbox', { name: 'Message' }), 'next')
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    live.push('done', { message_id: 'a1', limit_reached: false })
    live.close()
  })

  it('aborts the running stream when the sheet closes', async () => {
    const live = liveStream()
    let signal: AbortSignal | null | undefined
    stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
      'GET /api/chat-sessions/s1/messages': () => json([]),
      'POST /api/chat-sessions/s1/messages': (init) => {
        signal = init?.signal
        return live.response
      },
    })
    const onClose = vi.fn()
    const client = new QueryClient()
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <ChatSheet tripId={TRIP} canConfirm onClose={onClose} />
      </QueryClientProvider>,
    )
    await send('hi')
    await waitFor(() => expect(signal).toBeDefined())
    unmount()
    expect(signal?.aborted).toBe(true)
  })

  it('Close calls onClose', async () => {
    stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([]),
    })
    const onClose = vi.fn()
    renderSheet({ onClose })
    await userEvent.click(await screen.findByRole('button', { name: 'Close assistant' }))
    expect(onClose).toHaveBeenCalled()
  })

  it('focuses the message input when the sheet opens', async () => {
    stubApi({ [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([]) })
    renderSheet()
    const box = await screen.findByRole('textbox', { name: 'Message' })
    await waitFor(() => expect(box).toHaveFocus())
  })

  it('Escape closes the sheet', async () => {
    stubApi({ [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([]) })
    const onClose = vi.fn()
    renderSheet({ onClose })
    await userEvent.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalled()
  })

  it('shows the real status when the proposal was already answered (409)', async () => {
    let reads = 0
    stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
      'GET /api/chat-sessions/s1/messages': () => {
        reads += 1
        return json([msg({ id: 'a1', proposal, proposal_status: reads === 1 ? 'pending' : 'confirmed' })])
      },
      'POST /api/chat-messages/a1/confirm': () => json({ code: 'conflict', message: 'Already answered.' }, 409),
    })
    renderSheet()
    await userEvent.click(await screen.findByRole('button', { name: 'Confirm' }))
    expect(await screen.findByText('Applied')).toBeInTheDocument()
    expect(screen.queryByText('No longer applies')).not.toBeInTheDocument()
  })

  it('separates text before and after a tool call', async () => {
    const live = liveStream()
    stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
      'GET /api/chat-sessions/s1/messages': () => json([]),
      'POST /api/chat-sessions/s1/messages': () => live.response,
    })
    renderSheet()
    await send('hi')
    live.push('text', { delta: 'Let me check.' })
    live.push('tool', { id: 't1', name: 'get_trip', status: 'running' })
    live.push('tool', { id: 't1', name: 'get_trip', status: 'done' })
    live.push('text', { delta: 'Found it.' })
    await screen.findByText(/Found it\./)
    expect(document.querySelector('.chat__message--assistant .chat__bubble')?.textContent).toBe('Let me check.\n\nFound it.')
    live.close()
  })

  describe('working indicator', () => {
    const working = () => screen.queryByRole('img', { name: 'Thinking…' })
    const setup = () => {
      const live = liveStream()
      stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
        'GET /api/chat-sessions/s1/messages': () => json([]),
        'POST /api/chat-sessions/s1/messages': () => live.response,
      })
      return live
    }

    it('shows after send until the first text, hides when text arrives, shows again after a tool event', async () => {
      const live = setup()
      renderSheet()
      expect(working()).toBeNull()
      await send('hi')
      expect(await screen.findByRole('img', { name: 'Thinking…' })).toBeInTheDocument()
      live.push('text', { delta: 'Let me check.' })
      await screen.findByText('Let me check.')
      await waitFor(() => expect(working()).toBeNull())
      live.push('tool', { id: 't1', name: 'get_trip', status: 'running' })
      live.push('tool', { id: 't1', name: 'get_trip', status: 'done' })
      expect(await screen.findByRole('img', { name: 'Thinking…' })).toBeInTheDocument()
      live.push('text', { delta: 'Found it.' })
      await screen.findByText(/Found it\./)
      await waitFor(() => expect(working()).toBeNull())
      live.close()
    })

    it('is gone after done', async () => {
      const live = setup()
      renderSheet()
      await send('hi')
      await screen.findByRole('img', { name: 'Thinking…' })
      live.push('done', { message_id: 'a1', limit_reached: false })
      live.close()
      await waitFor(() => expect(working()).toBeNull())
    })

    it('is gone after an error event', async () => {
      const live = setup()
      renderSheet()
      await send('hi')
      await screen.findByRole('img', { name: 'Thinking…' })
      live.push('error', { code: 'llm_failed', message: 'boom' })
      live.close()
      await screen.findByRole('alert')
      await waitFor(() => expect(working()).toBeNull())
    })

    it('is gone when the sheet closes mid-reply', async () => {
      const live = liveStream()
      const calls = stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
        'GET /api/chat-sessions/s1/messages': () => json([]),
        'POST /api/chat-sessions/s1/messages': () => live.response,
      })
      const onClose = vi.fn()
      const view = renderSheet({ onClose })
      await send('hi')
      await screen.findByRole('img', { name: 'Thinking…' })
      await userEvent.click(screen.getByRole('button', { name: 'Close assistant' }))
      expect(onClose).toHaveBeenCalled()
      view.unmount()
      const post = calls.find((c) => c.key === 'POST /api/chat-sessions/s1/messages')
      expect(post?.init?.signal?.aborted).toBe(true)
      expect(working()).toBeNull()
    })
  })

  it('announces a proposal-only reply', async () => {
    const live = liveStream()
    stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
      'GET /api/chat-sessions/s1/messages': () => json([]),
      'POST /api/chat-sessions/s1/messages': () => live.response,
    })
    renderSheet()
    await send('hi')
    live.push('proposal', { message_id: 'a1', ...proposal, status: 'pending' })
    live.push('done', { message_id: 'a1', limit_reached: false })
    live.close()
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Add a stop in Sintra'))
  })
})
