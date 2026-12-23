import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { seedItinerary } from '../trips/testSeed'
import { db, type SyncedRow } from '../../shared/offline/db'
import { syncEngine } from '../../shared/offline/instance'
import { ChatSheet, RECOVERY } from './ChatSheet'
import { liveStream, sse, stubApi } from './testUtil'

const defaultRecoveryDelays = RECOVERY.delays

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  RECOVERY.delays = defaultRecoveryDelays // tests that shorten the recovery must not leak it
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
    { op: 'add_stop', label: 'Add to day 1: Sintra' },
    { op: 'remove_stop', label: 'Remove Cascais' },
  ],
}

function renderSheet(
  props: { canConfirm?: boolean; onClose?: () => void; view?: { day_id?: string; stop_id?: string }; issues?: unknown[] } = {},
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  if (props.issues) client.setQueryData(['trips', TRIP, 'feasibility'], props.issues)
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
    expect(await screen.findByText('Porto.')).toBeInTheDocument()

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
    expect(within(card).getByText('Add to day 1: Sintra')).toBeInTheDocument()
    expect(within(card).getByText('Remove Cascais')).toBeInTheDocument()

    await userEvent.click(within(card).getByRole('button', { name: 'Confirm' }))
    expect(await within(card).findByText('Applied')).toBeInTheDocument()
    expect(within(card).queryByRole('button', { name: 'Confirm' })).not.toBeInTheDocument()
    expect(calls.some((c) => c.key === 'POST /api/chat-messages/a1/confirm')).toBe(true)
    expect(syncNow).toHaveBeenCalled()
  })

  it('offers Undo after Confirm and after a reload, from the stored undo plan', async () => {
    await seedItinerary({ id: TRIP, title: 'T', start_date: null }, 'editor', [
      { id: 'd1', trip_id: TRIP, position: 0, title: null, notes: null, overnight_stop_id: null, version: 3, stops: [] },
    ])
    await db.stops.put({ id: 's9', day_id: 'd1', version: 7, position: 0, deleted_at: null } as SyncedRow)
    vi.spyOn(syncEngine, 'syncNow').mockResolvedValue(undefined as never)
    const proposal_applied = {
      op_indexes: [0],
      undo: [{ table: 'stops', id: 's9', base_version: 7, deleted: true, data: {} }],
      days: [{ day_id: 'd1', version: 3, lodging_id: null, stops: [{ id: 's9', version: 7 }] }],
    }
    const confirmed = msg({ id: 'a1', proposal, proposal_status: 'confirmed', proposal_applied })
    stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
      'GET /api/chat-sessions/s1/messages': () => json([msg({ id: 'a1', proposal, proposal_status: 'pending' })]),
      'POST /api/chat-messages/a1/confirm': () => json({ message: confirmed, applied: 1, proposal_applied }),
    })
    renderSheet()
    const card = await screen.findByRole('group', { name: 'Proposed changes' })
    await userEvent.click(within(card).getByRole('button', { name: 'Confirm' }))
    await userEvent.click(await within(card).findByRole('button', { name: 'Undo' }))
    expect(await within(card).findByText(/^Undone/)).toBeInTheDocument()
    expect((await db.outbox.get('stops:s9'))?.deleted).toBe(true)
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
    expect(await screen.findByText('Add to day 1: Sintra')).toBeInTheDocument()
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

  describe('recovery', () => {
    beforeEach(() => {
      RECOVERY.delays = [5, 5, 5, 5]
    })

    const busy = () =>
      json({ code: 'conflict', message: 'A reply is still being written in this chat. Please wait.' }, 409)
    const working = () => screen.queryByRole('img', { name: /Thinking…|Still working/ })

    it('keeps the indicator on a 409, polls, then frees the input with the text restored', async () => {
      let running = 0 // set when the send is rejected: the other turn runs for two polls
      const calls = stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([{ ...session, turn_running: running-- > 0 }]),
        'GET /api/chat-sessions/s1/messages': () =>
          json([msg({ id: 'u', role: 'user', content: [{ type: 'text', text: 'first' }] }), msg({ id: 'a', content: [{ type: 'text', text: 'Stored reply' }] })]),
        'POST /api/chat-sessions/s1/messages': () => {
          running = 2
          return busy()
        },
      })
      renderSheet()
      await send('second message')
      expect(await screen.findByRole('img', { name: 'Still working on your last message…' })).toBeInTheDocument()
      expect(screen.getByRole('status')).toHaveTextContent('Still working on your last message…')
      expect(screen.getByText('Still working on your last message…', { selector: '.chat__working-label' })).toBeVisible()
      expect(screen.getByRole('textbox', { name: 'Message' })).toBeDisabled() // locked while waiting
      expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
      expect(await screen.findByText('Stored reply')).toBeInTheDocument()
      await waitFor(() => expect(working()).toBeNull())
      // The typed text is not lost and can be sent again.
      expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('second message')
      // Focus returns in an effect once the input is enabled again, so wait for it instead of reading it at once.
      await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled())
      await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus())
      expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
      expect(screen.queryByRole('alert')).toBeNull()
      expect(calls.filter((c) => c.key === `GET /api/trips/${TRIP}/chat-sessions`).length).toBeGreaterThanOrEqual(3)
    })

    it('polls after the stream breaks mid-reply and shows the stored reply', async () => {
      const live = liveStream()
      let polls = 0 // the turn is still running for the first two polls after the break
      let stored = false // nothing is stored when the sheet opens
      stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([{ ...session, turn_running: stored && polls++ < 2 }]),
        'GET /api/chat-sessions/s1/messages': () =>
          json(
            stored
              ? [
                  msg({ id: 'u', role: 'user', content: [{ type: 'text', text: 'Where to eat?' }] }),
                  msg({ id: 'a', content: [{ type: 'text', text: 'Try Porto.' }] }),
                ]
              : [],
          ),
        'POST /api/chat-sessions/s1/messages': () => {
          stored = true
          return live.response
        },
      })
      renderSheet()
      await send('Where to eat?')
      live.push('text', { delta: 'Try ' })
      await screen.findByText('Try')
      live.fail()
      expect(await screen.findByRole('img', { name: 'Still working on your last message…' })).toBeInTheDocument()
      expect(await screen.findByText('Try Porto.', { selector: '.chat__md-p' })).toBeInTheDocument()
      expect(polls).toBe(3)
      expect(screen.getByText('Where to eat?')).toBeInTheDocument()
      expect(screen.getByRole('status')).toHaveTextContent('Try Porto.') // announced for screen readers
      await waitFor(() => expect(working()).toBeNull())
      expect(screen.queryByRole('alert')).toBeNull()
      // The input is free again for the next message.
      await userEvent.type(screen.getByRole('textbox', { name: 'Message' }), 'again')
      expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
    })

    it('keeps a repeated text: a second identical message that was not stored comes back', async () => {
      stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([{ ...session, turn_running: false }]),
        // Only the first "ok" and its reply are stored; the second send never reached the server.
        'GET /api/chat-sessions/s1/messages': () =>
          json([msg({ id: 'u', role: 'user', content: [{ type: 'text', text: 'ok' }] }), msg({ id: 'a', content: [{ type: 'text', text: 'Fine.' }] })]),
        'POST /api/chat-sessions/s1/messages': () => {
          throw new TypeError('network error')
        },
      })
      renderSheet()
      await send('ok')
      await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled())
      expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('ok')
    })

    it('says the assistant is unreachable when a normal send never arrived', async () => {
      stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([{ ...session, turn_running: false }]),
        'GET /api/chat-sessions/s1/messages': () =>
          json([msg({ id: 'u', role: 'user', content: [{ type: 'text', text: 'ok' }] }), msg({ id: 'a', content: [{ type: 'text', text: 'Fine.' }] })]),
        'POST /api/chat-sessions/s1/messages': () => {
          throw new TypeError('network error')
        },
      })
      renderSheet()
      await send('ok')
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not reach the assistant.')
      expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('ok')
      await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus())
    })

    it('keeps a stored question whose response was lost: no alert, reply shown', async () => {
      let posted = false
      stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([{ ...session, turn_running: false }]),
        'GET /api/chat-sessions/s1/messages': () => json(posted ? [msg({ id: 'u', role: 'user', content: [{ type: 'text', text: 'hello' }] }), msg({ id: 'a', content: [{ type: 'text', text: 'Hi there.' }] })] : []),
        'POST /api/chat-sessions/s1/messages': () => {
          posted = true
          throw new TypeError('network error')
        },
      })
      renderSheet()
      await send('hello')
      await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled())
      expect((await screen.findAllByText('Hi there.')).length).toBeGreaterThan(0)
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('')
    })

    it('says interrupted when the lost-response question has no reply', async () => {
      let posted = false
      stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([{ ...session, turn_running: false }]),
        'GET /api/chat-sessions/s1/messages': () => json(posted ? [msg({ id: 'u', role: 'user', content: [{ type: 'text', text: 'hello' }] })] : []),
        'POST /api/chat-sessions/s1/messages': () => {
          posted = true
          throw new TypeError('network error')
        },
      })
      renderSheet()
      await send('hello')
      await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled())
      expect(await screen.findByRole('alert')).toHaveTextContent('The answer was interrupted.')
      expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('hello')
    })

    it('says unreachable when another device added a different message', async () => {
      let posted = false
      stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([{ ...session, turn_running: false }]),
        'GET /api/chat-sessions/s1/messages': () => json(posted ? [msg({ id: 'o', role: 'user', content: [{ type: 'text', text: 'from another device' }] })] : []),
        'POST /api/chat-sessions/s1/messages': () => {
          posted = true
          throw new TypeError('network error')
        },
      })
      renderSheet()
      await send('hello')
      await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled())
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not reach the assistant.')
      expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('hello')
    })

    it('shows no recovery when no chat could be created', async () => {
      const calls = stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([]),
        [`POST /api/trips/${TRIP}/chat-sessions`]: () => {
          throw new TypeError('network error')
        },
      })
      renderSheet()
      await send('hi')
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not reach the assistant.')
      expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('hi')
      expect(calls.filter((c) => c.key.startsWith('GET')).length).toBe(1)
    })

    it('moves focus back to the input after a capped wait', async () => {
      stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([{ ...session, turn_running: true }]),
        'GET /api/chat-sessions/s1/messages': () => json([]),
        'POST /api/chat-sessions/s1/messages': busy,
      })
      renderSheet()
      await send('second message')
      await screen.findByRole('alert')
      await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus())
    })

    it('tells the user when the stored history ends with their message and no reply', async () => {
      const live = liveStream()
      let stored = false
      stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([{ ...session, turn_running: false }]),
        'GET /api/chat-sessions/s1/messages': () =>
          json(stored ? [msg({ id: 'u', role: 'user', content: [{ type: 'text', text: 'Plan day 1' }] })] : []),
        'POST /api/chat-sessions/s1/messages': () => {
          stored = true
          return live.response
        },
      })
      renderSheet()
      await send('Plan day 1')
      live.fail()
      expect(await screen.findByRole('alert')).toHaveTextContent('The answer was interrupted. Send your message again.')
      await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('Plan day 1'))
      expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus()
    })

    describe('opening on a stored history that ends with the user message', () => {
      const stored = () =>
        stubApi({
          [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([{ ...session, turn_running: false }]),
          'GET /api/chat-sessions/s1/messages': () => json([msg({ id: 'u', role: 'user', content: [{ type: 'text', text: 'Plan day 1' }] })]),
        })

      it('shows the interrupted alert and puts the question in the focused input', async () => {
        stored()
        renderSheet()
        expect(await screen.findByRole('alert')).toHaveTextContent('The answer was interrupted. Send your message again.')
        const box = screen.getByRole('textbox', { name: 'Message' })
        await waitFor(() => expect(box).toHaveValue('Plan day 1'))
        await waitFor(() => expect(box).toHaveFocus())
        expect(screen.getAllByText('Plan day 1')).toHaveLength(1)
      })

      it('does nothing for a viewer', async () => {
        stored()
        renderSheet({ canConfirm: false })
        await screen.findByText('Plan day 1')
        expect(screen.queryByRole('alert')).toBeNull()
        expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('')
      })

      it('does nothing while the turn is still running', async () => {
        stubApi({
          [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([{ ...session, turn_running: true }]),
          'GET /api/chat-sessions/s1/messages': () => json([msg({ id: 'u', role: 'user', content: [{ type: 'text', text: 'Plan day 1' }] })]),
        })
        renderSheet()
        await screen.findByText('Plan day 1')
        expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('')
      })

      it('does nothing while offline', async () => {
        vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
        stored()
        renderSheet()
        await screen.findByText('Plan day 1')
        expect(screen.queryByText('The answer was interrupted. Send your message again.')).toBeNull()
        expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('')
      })

      describe('history loaded offline, then the device comes back online', () => {
        const goOnline = (spy: { mockReturnValue: (v: boolean) => unknown }, on: boolean) => {
          spy.mockReturnValue(on)
          act(() => void window.dispatchEvent(new Event(on ? 'online' : 'offline')))
        }
        const ALERT = 'The answer was interrupted. Send your message again.'

        it('shows the alert and puts the question in the input once', async () => {
          const spy = vi.spyOn(navigator, 'onLine', 'get')
          spy.mockReturnValue(false)
          stored()
          renderSheet()
          await screen.findByText('Plan day 1')
          expect(screen.queryByRole('alert')).toBeNull()
          goOnline(spy, true)
          expect(await screen.findByRole('alert')).toHaveTextContent(ALERT)
          const box = screen.getByRole('textbox', { name: 'Message' })
          await waitFor(() => expect(box).toHaveValue('Plan day 1'))
          await userEvent.clear(box)
          goOnline(spy, false)
          goOnline(spy, true)
          expect(box).toHaveValue('')
        })

        it('keeps text the user typed while offline', async () => {
          const spy = vi.spyOn(navigator, 'onLine', 'get')
          spy.mockReturnValue(false)
          stored()
          renderSheet()
          await screen.findByText('Plan day 1')
          const box = screen.getByRole('textbox', { name: 'Message' })
          await userEvent.type(box, 'my own text')
          goOnline(spy, true)
          expect(box).toHaveValue('my own text')
          expect(screen.queryByRole('alert')).toBeNull()
        })

        it('does nothing for a viewer', async () => {
          const spy = vi.spyOn(navigator, 'onLine', 'get')
          spy.mockReturnValue(false)
          stored()
          renderSheet({ canConfirm: false })
          await screen.findByText('Plan day 1')
          goOnline(spy, true)
          expect(screen.queryByRole('alert')).toBeNull()
          expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('')
        })

        it('does nothing while the turn is running', async () => {
          const spy = vi.spyOn(navigator, 'onLine', 'get')
          spy.mockReturnValue(false)
          stubApi({
            [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([{ ...session, turn_running: true }]),
            'GET /api/chat-sessions/s1/messages': () => json([msg({ id: 'u', role: 'user', content: [{ type: 'text', text: 'Plan day 1' }] })]),
          })
          renderSheet()
          await screen.findByText('Plan day 1')
          goOnline(spy, true)
          expect(screen.queryByText(ALERT)).toBeNull()
          expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('')
        })
      })
    })

    it('keeps the stored question once after an interrupted answer is sent again', async () => {
      const live = liveStream()
      let posts = 0
      stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([{ ...session, turn_running: false }]),
        'GET /api/chat-sessions/s1/messages': () =>
          json(posts ? [msg({ id: 'u', role: 'user', content: [{ type: 'text', text: 'Plan day 1' }] })] : []),
        'POST /api/chat-sessions/s1/messages': () => {
          posts += 1
          return posts === 1 ? live.response : liveStream().response
        },
      })
      renderSheet()
      await send('Plan day 1')
      live.fail()
      await screen.findByRole('alert')
      await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('Plan day 1'))
      expect(screen.getAllByText('Plan day 1')).toHaveLength(1) // the stored question stays in the history
      await userEvent.click(screen.getByRole('button', { name: 'Send' }))
      await waitFor(() => expect(posts).toBe(2))
      expect(await screen.findAllByText('Plan day 1')).toHaveLength(1)
    })

    it('keeps one question, the alert, the text and focus when the reused resend is interrupted again', async () => {
      const first = liveStream()
      const second = liveStream()
      let posts = 0
      stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([{ ...session, turn_running: false }]),
        'GET /api/chat-sessions/s1/messages': () =>
          json(posts ? [msg({ id: 'u', role: 'user', content: [{ type: 'text', text: 'Plan day 1' }] })] : []),
        'POST /api/chat-sessions/s1/messages': () => {
          posts += 1
          return posts === 1 ? first.response : second.response
        },
      })
      renderSheet()
      await send('Plan day 1')
      first.fail()
      await screen.findByRole('alert')
      const input = screen.getByRole('textbox', { name: 'Message' })
      await waitFor(() => expect(input).toHaveValue('Plan day 1'))
      await userEvent.click(screen.getByRole('button', { name: 'Send' }))
      await waitFor(() => expect(posts).toBe(2))
      second.fail()
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('The answer was interrupted. Send your message again.'))
      await waitFor(() => expect(input).toHaveValue('Plan day 1'))
      expect(screen.getAllByText('Plan day 1')).toHaveLength(1)
      await waitFor(() => expect(input).toHaveFocus())
    })

    it('keeps one question, the text and focus when the reused resend gets a 409', async () => {
      const first = liveStream()
      let posts = 0
      stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([{ ...session, turn_running: false }]),
        'GET /api/chat-sessions/s1/messages': () =>
          json(posts ? [msg({ id: 'u', role: 'user', content: [{ type: 'text', text: 'Plan day 1' }] })] : []),
        'POST /api/chat-sessions/s1/messages': () => {
          posts += 1
          return posts === 1 ? first.response : busy()
        },
      })
      renderSheet()
      await send('Plan day 1')
      first.fail()
      await screen.findByRole('alert')
      const input = screen.getByRole('textbox', { name: 'Message' })
      await waitFor(() => expect(input).toHaveValue('Plan day 1'))
      await userEvent.click(screen.getByRole('button', { name: 'Send' }))
      await waitFor(() => expect(posts).toBe(2))
      await waitFor(() => expect(input).toBeEnabled())
      await waitFor(() => expect(input).toHaveValue('Plan day 1'))
      expect(screen.getAllByText('Plan day 1')).toHaveLength(1)
      await waitFor(() => expect(input).toHaveFocus())
    })

    it('shows unreachable, one question, the text and focus when the reused resend never reaches the server', async () => {
      const first = liveStream()
      let posts = 0
      stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([{ ...session, turn_running: false }]),
        'GET /api/chat-sessions/s1/messages': () =>
          json(posts ? [msg({ id: 'u', role: 'user', content: [{ type: 'text', text: 'Plan day 1' }] })] : []),
        'POST /api/chat-sessions/s1/messages': () => {
          posts += 1
          if (posts === 1) return first.response
          throw new TypeError('network error')
        },
      })
      renderSheet()
      await send('Plan day 1')
      first.fail()
      await screen.findByRole('alert')
      const input = screen.getByRole('textbox', { name: 'Message' })
      await waitFor(() => expect(input).toHaveValue('Plan day 1'))
      await userEvent.click(screen.getByRole('button', { name: 'Send' }))
      await waitFor(() => expect(posts).toBe(2))
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Could not reach the assistant.'))
      await waitFor(() => expect(input).toHaveValue('Plan day 1'))
      expect(screen.getAllByText('Plan day 1')).toHaveLength(1)
      await waitFor(() => expect(input).toHaveFocus())
    })

    it('shows both questions when the restored text is edited before sending', async () => {
      const live = liveStream()
      let posts = 0
      stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([{ ...session, turn_running: false }]),
        'GET /api/chat-sessions/s1/messages': () =>
          json(posts ? [msg({ id: 'u', role: 'user', content: [{ type: 'text', text: 'Plan day 1' }] })] : []),
        'POST /api/chat-sessions/s1/messages': () => {
          posts += 1
          return posts === 1 ? live.response : liveStream().response
        },
      })
      renderSheet()
      await send('Plan day 1')
      live.fail()
      await screen.findByRole('alert')
      const input = screen.getByRole('textbox', { name: 'Message' })
      await waitFor(() => expect(input).toHaveValue('Plan day 1'))
      await userEvent.clear(input)
      await userEvent.type(input, 'Plan day 2')
      await userEvent.click(screen.getByRole('button', { name: 'Send' }))
      await waitFor(() => expect(posts).toBe(2))
      expect(await screen.findByText('Plan day 2')).toBeInTheDocument()
      expect(screen.getByText('Plan day 1')).toBeInTheDocument()
    })

    it('drops the question and the half-written reply after a capped wait', async () => {
      const live = liveStream()
      stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([{ ...session, turn_running: true }]),
        'GET /api/chat-sessions/s1/messages': () => json([]),
        'POST /api/chat-sessions/s1/messages': () => live.response,
      })
      renderSheet()
      await send('Where to eat?')
      live.push('text', { delta: 'Try ' })
      await screen.findByText('Try')
      live.fail()
      await screen.findByRole('alert')
      expect(screen.queryByText('Try')).toBeNull()
      expect(screen.queryByText('Where to eat?')).toBeNull()
      expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('Where to eat?')
    })

    it('does not wait when the device goes offline during the send', async () => {
      const calls = stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
        'GET /api/chat-sessions/s1/messages': () => json([]),
        'POST /api/chat-sessions/s1/messages': () => {
          vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
          return busy()
        },
      })
      renderSheet()
      await send('hi')
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not reach the assistant.')
      expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('hi')
      expect(calls.filter((c) => c.key.startsWith('GET')).length).toBe(2) // only the initial load
    })

    it('ends with unreachable when every poll fails', async () => {
      let loaded = false
      stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => {
          if (!loaded) {
            loaded = true
            return json([session])
          }
          throw new TypeError('network error')
        },
        'GET /api/chat-sessions/s1/messages': () => json([]),
        'POST /api/chat-sessions/s1/messages': busy,
      })
      renderSheet()
      await send('hi')
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not reach the assistant.')
    })

    it('starts in the recovering state when the session already has a running turn', async () => {
      let polls = 0
      stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([{ ...session, turn_running: polls++ < 2 }]),
        'GET /api/chat-sessions/s1/messages': () =>
          json(polls > 2 ? [msg({ id: 'a', content: [{ type: 'text', text: 'Done now' }] })] : []),
      })
      renderSheet()
      expect(await screen.findByRole('img', { name: 'Still working on your last message…' })).toBeInTheDocument()
      expect(screen.getByRole('textbox', { name: 'Message' })).toBeDisabled()
      expect(await screen.findByText('Done now')).toBeInTheDocument()
      await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toBeEnabled())
    })

    it('stops polling when the sheet closes', async () => {
      const calls = stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([{ ...session, turn_running: true }]),
        'GET /api/chat-sessions/s1/messages': () => json([]),
        'POST /api/chat-sessions/s1/messages': busy,
      })
      const view = renderSheet()
      await send('hi')
      await screen.findByRole('img', { name: 'Still working on your last message…' })
      view.unmount()
      const after = () => calls.filter((c) => c.key === `GET /api/trips/${TRIP}/chat-sessions`).length
      const before = after()
      await new Promise((r) => setTimeout(r, 60))
      expect(after()).toBe(before)
    })

    it('ends a capped wait with an error and the text back in the input', async () => {
      stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([{ ...session, turn_running: true }]),
        'GET /api/chat-sessions/s1/messages': () => json([]),
        'POST /api/chat-sessions/s1/messages': busy,
      })
      renderSheet()
      await send('second message')
      expect(await screen.findByRole('alert')).toHaveTextContent('Still answering the last message.')
      expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('second message')
      expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
      expect(working()).toBeNull()
    })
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
    await userEvent.click(await screen.findByRole('button', { name: 'Back to trip' }))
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
    expect([...document.querySelectorAll('.chat__message--assistant .chat__md-p')].map((p) => p.textContent)).toEqual(['Let me check.', 'Found it.'])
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
      await userEvent.click(screen.getByRole('button', { name: 'Back to trip' }))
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
    // The card's own preview region is a status too; the announcer is the one that names the proposal.
    await waitFor(() => expect(screen.getAllByRole('status').some((el) => el.textContent?.includes('Add a stop in Sintra'))).toBe(true))
  })
  describe('place cards', () => {
    const cafe = { place_id: 'p1', name: 'Cafe Alfama', category: 'cafe', lat: 2.1, lon: 1, opening_hours: null }
    const bar = { place_id: 'p2', name: 'Bar Bairro', category: 'bar', lat: 2.2, lon: 1, opening_hours: null }
    const pending = msg({
      id: 'prop1',
      content: [{ type: 'text', text: 'Proposed adding 2 place(s) to a day.' }],
      proposal: {
        summary: '',
        summary_code: 'add_places',
        summary_params: { count: 2 },
        ops: [{ op: 'add_stop', label: 'x' }],
        display: [
          { code: 'add_stop', params: { name: 'Cafe Alfama', day: 1 } },
          { code: 'add_stop', params: { name: 'Bar Bairro', day: 1 } },
        ],
      },
      proposal_status: 'pending',
    })

    const seed = () =>
      seedItinerary({ id: TRIP, title: 'T' }, 'editor', [
        { id: 'd1', trip_id: TRIP, position: 0, title: null, notes: null, overnight_stop_id: null, version: 1, stops: [] },
      ])

    it('adds the places to the open day and shows the returned proposal without its fixed English line', async () => {
      await seed()
      const calls = stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
        'GET /api/chat-sessions/s1/messages': () => json([msg({ id: 'a1', content: [{ type: 'text', text: 'Try Cafe Alfama and Bar Bairro.' }], places: [cafe, bar] })]),
        'POST /api/chat-messages/a1/add-place': () => json(pending),
      })
      renderSheet({ view: { day_id: 'd1' } })
      await userEvent.click(await screen.findByRole('button', { name: 'Add all 2 to day 1' }))
      const card = await screen.findByRole('group', { name: 'Proposed changes' })
      expect(within(card).getByText('Add 2 places to a day')).toBeInTheDocument()
      expect(within(card).getByText('Add Cafe Alfama to day 1')).toBeInTheDocument()
      expect(screen.queryByText('Proposed adding 2 place(s) to a day.')).not.toBeInTheDocument()
      const post = calls.find((c) => c.key === 'POST /api/chat-messages/a1/add-place')!
      expect(JSON.parse(post.init!.body as string)).toEqual({ place_ids: ['p1', 'p2'], day_id: 'd1' })
    })

    it('shows the place cards of a streamed reply from the done event', async () => {
      await seed()
      const live = liveStream()
      stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
        'GET /api/chat-sessions/s1/messages': () => json([]),
        'POST /api/chat-sessions/s1/messages': () => live.response,
        'POST /api/chat-messages/a9/add-place': () => json(pending),
      })
      renderSheet({ view: { day_id: 'd1' } })
      await send('where to eat?')
      live.push('text', { delta: 'Try Cafe Alfama.' })
      live.push('done', { message_id: 'a9', limit_reached: false, places: [cafe] })
      live.close()
      await userEvent.click(await screen.findByRole('button', { name: 'Add to day 1: Cafe Alfama' }))
      expect(await screen.findByRole('group', { name: 'Proposed changes' })).toBeInTheDocument()
    })

    it('shows travel cards of a streamed reply from the done event', async () => {
      await seed()
      const live = liveStream()
      stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
        'GET /api/chat-sessions/s1/messages': () => json([]),
        'POST /api/chat-sessions/s1/messages': () => live.response,
      })
      renderSheet({ view: { day_id: 'd1' } })
      await send('flights?')
      live.push('text', { delta: 'Here you go.' })
      live.push('done', {
        message_id: 'a8',
        limit_reached: false,
        places: [],
        travel_results: [
          {
            query: { kind: 'flight', from: { name: 'Lisbon', lat: 1, lon: 2 }, to: { name: 'Porto', lat: 3, lon: 4 }, place: null, depart_date: null, return_date: null, check_in: null, check_out: null, travellers: null },
            mode: 'web',
            reason: null,
            error: null,
            results: [{ kind: 'flight', title: 'TAP TP1932', provider: null, depart_at: null, arrive_at: null, check_in: null, check_out: null, price: null, currency: null, price_is_estimate: true, url: 'https://www.flytap.com/x' }],
          },
        ],
      })
      live.close()
      expect(await screen.findByText('TAP TP1932')).toBeInTheDocument()
      expect(screen.getByRole('link', { name: /^Google Flights/ })).toBeInTheDocument()
    })

    it('shows the error of a failed add', async () => {
      await seed()
      stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
        'GET /api/chat-sessions/s1/messages': () => json([msg({ id: 'a1', places: [cafe] })]),
        'POST /api/chat-messages/a1/add-place': () => json({ code: 'conflict', message: 'Conflict' }, 409),
      })
      renderSheet({ view: { day_id: 'd1' } })
      await userEvent.click(await screen.findByRole('button', { name: 'Add to day 1: Cafe Alfama' }))
      expect(await screen.findByRole('alert')).toBeInTheDocument()
      expect(screen.queryByRole('group', { name: 'Proposed changes' })).not.toBeInTheDocument()
    })

    it('shows a viewer the cards but no Add button', async () => {
      await seed()
      stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
        'GET /api/chat-sessions/s1/messages': () => json([msg({ id: 'a1', places: [cafe] })]),
      })
      renderSheet({ canConfirm: false, view: { day_id: 'd1' } })
      expect(await screen.findByText('Cafe Alfama')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Add/ })).not.toBeInTheDocument()
    })
  })

  describe('starters and context chip', () => {
    const day = (id: string, position: number, title: string | null = null) => ({
      id,
      trip_id: TRIP,
      position,
      title,
      notes: null,
      overnight_stop_id: null,
      version: 1,
      stops: [],
    })
    const seed = () =>
      seedItinerary({ id: TRIP, title: 'T', travel_style: 'road_trip', daily_budget_minor: 5000 }, 'editor', [
        day('d1', 0),
        day('d2', 1, 'Coast'),
      ])
    const overfull = { severity: 'warning', day_id: 'd2', stop_id: null, code: 'day_overfull', message: '' }
    const empty = () =>
      stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([]),
        [`POST /api/trips/${TRIP}/chat-sessions`]: () => json(session, 201),
        'POST /api/chat-sessions/s1/messages': () => new Response(sse('done', { message_id: 'm1', places: [] }), { status: 200 }),
      })

    it('offers starters for the trip state when the chat is empty and sends the tapped one', async () => {
      await seed()
      const calls = empty()
      renderSheet({ view: { day_id: 'd2' }, issues: [overfull] })
      const starter = await screen.findByRole('button', { name: 'Make day 2 less packed' })
      expect(screen.getByRole('button', { name: "What's left in the budget?" })).toBeInTheDocument()
      await userEvent.click(starter)
      const post = await waitFor(() => calls.find((c) => c.key === 'POST /api/chat-sessions/s1/messages')!)
      expect(JSON.parse(post.init!.body as string)).toEqual({ text: 'Make day 2 less packed', view: { day_id: 'd2' } })
      expect(await screen.findByText('Make day 2 less packed')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: "What's left in the budget?" })).not.toBeInTheDocument()
    })

    it('offers no starters when the conversation already has messages', async () => {
      await seed()
      stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
        'GET /api/chat-sessions/s1/messages': () => json([msg({ id: 'u', role: 'user', content: [{ type: 'text', text: 'Hello' }] })]),
      })
      renderSheet({ issues: [overfull] })
      expect(await screen.findByText('Hello')).toBeInTheDocument()
      expect(screen.queryByRole('group', { name: 'Suggestions' })).not.toBeInTheDocument()
    })

    it('shows the open day in a chip and drops the view from the send when it is removed', async () => {
      await seed()
      const calls = empty()
      renderSheet({ view: { day_id: 'd2' } })
      expect(await screen.findByText('Coast')).toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: 'Remove Coast from the question' }))
      expect(screen.queryByText('Coast')).not.toBeInTheDocument()
      await send('Where to eat?')
      const post = await waitFor(() => calls.find((c) => c.key === 'POST /api/chat-sessions/s1/messages')!)
      expect(JSON.parse(post.init!.body as string)).toEqual({ text: 'Where to eat?' })
    })

    it('names the chip by what the question is about', async () => {
      await seed()
      empty()
      renderSheet({ view: { day_id: 'd2' } })
      expect(await screen.findByRole('group', { name: 'Asking about Coast' })).toBeInTheDocument()
    })

    it('moves focus to the input when the chip is removed', async () => {
      await seed()
      empty()
      renderSheet({ view: { day_id: 'd2' } })
      await userEvent.click(await screen.findByRole('button', { name: 'Remove Coast from the question' }))
      expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus()
    })

    it('moves focus into the sheet when the chip is removed while a turn is recovering', async () => {
      RECOVERY.delays = [60_000] // one long wait: the recovery cannot end during the test, however loaded the machine is
      await seed()
      let polls = 0
      stubApi({
        [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([{ ...session, turn_running: polls++ < 100_000 }]),
        'GET /api/chat-sessions/s1/messages': () => json([]),
      })
      renderSheet({ view: { day_id: 'd2' } })
      expect(await screen.findByRole('img', { name: 'Still working on your last message…' })).toBeInTheDocument()
      const input = screen.getByRole('textbox', { name: 'Message' })
      expect(input).toBeDisabled()
      await userEvent.click(await screen.findByRole('button', { name: 'Remove Coast from the question' }))
      expect(document.body).not.toHaveFocus()
      const sheet = screen.getByRole('region', { name: 'Assistant' })
      expect(sheet).toContainElement(document.activeElement as HTMLElement)
      expect(document.activeElement).not.toBe(input)
    })

    it('keeps focus on the input after a starter is tapped', async () => {
      await seed()
      empty()
      renderSheet()
      await userEvent.click(await screen.findByRole('button', { name: 'Check my trip for problems' }))
      await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus())
    })

    it('brings the chip back when another day opens', async () => {
      await seed()
      empty()
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      const sheet = (day: string) => (
        <QueryClientProvider client={client}>
          <ChatSheet tripId={TRIP} canConfirm view={{ day_id: day }} onClose={() => {}} />
        </QueryClientProvider>
      )
      const { rerender } = render(sheet('d2'))
      await userEvent.click(await screen.findByRole('button', { name: 'Remove Coast from the question' }))
      expect(screen.queryByText('Coast')).not.toBeInTheDocument()
      rerender(sheet('d1'))
      expect(await screen.findByText('Day 1')).toBeInTheDocument()
    })

    it('shows the day number when the day has no title', async () => {
      await seed()
      empty()
      renderSheet({ view: { day_id: 'd1' } })
      expect(await screen.findByText('Day 1')).toBeInTheDocument()
    })
  })
})

describe('ChatSheet status card', () => {
  const empty = { [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([]) }

  it('shows the status card only while the conversation is empty', async () => {
    stubApi({ ...empty, [`POST /api/trips/${TRIP}/chat-sessions`]: () => json(session), 'POST /api/chat-sessions/s1/messages': () => liveStream().response })
    renderSheet()
    expect(await screen.findByRole('region', { name: 'What is still missing' })).toBeInTheDocument()
    await send('hello')
    await waitFor(() => expect(screen.queryByRole('region', { name: 'What is still missing' })).not.toBeInTheDocument())
  })

  it('hides the status card for an existing conversation', async () => {
    stubApi({
      [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
      'GET /api/chat-sessions/s1/messages': () => json([msg({ id: 'u', role: 'user', content: [{ type: 'text', text: 'Plan day 1' }] })]),
    })
    renderSheet()
    await screen.findByText('Plan day 1')
    expect(screen.queryByRole('region', { name: 'What is still missing' })).not.toBeInTheDocument()
  })
})
