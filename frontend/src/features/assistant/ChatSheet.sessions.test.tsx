import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type Ref } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { seedItinerary } from '../trips/testSeed'
import { AssistantLauncher } from './AssistantLauncher'
import { ChatSheet, type ChatSheetHandle, RECOVERY } from './ChatSheet'
import { getSnapshot, setPlaceMarkers, setPreview } from './mapChannel'
import { liveStream, stubApi } from './testUtil'

const defaultRecoveryDelays = RECOVERY.delays

beforeEach(async () => {
  await seedItinerary({ id: TRIP, title: 'T', start_date: null }, 'owner', [])
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  RECOVERY.delays = defaultRecoveryDelays
  setPlaceMarkers(null)
  setPreview(null)
})

const TRIP = 'trip-1'
const SESSIONS = `GET /api/trips/${TRIP}/chat-sessions`
const CREATE = `POST /api/trips/${TRIP}/chat-sessions`
const json = (b: unknown, status = 200) => Response.json(b, { status })
const session = (id: string, at: string, over: Record<string, unknown> = {}) => ({
  id,
  trip_id: TRIP,
  title: null,
  created_at: 'x',
  last_message_at: at,
  ...over,
})
const older = session('s1', '2026-11-01T10:00:00Z')
const latest = session('s2', '2026-11-09T10:00:00Z')
const msg = (id: string, role: 'user' | 'assistant', text: string, over: Record<string, unknown> = {}) => ({
  id,
  role,
  content: [{ type: 'text', text }],
  proposal: null,
  proposal_status: null,
  created_at: 'x',
  ...over,
})

const history = {
  'GET /api/chat-sessions/s1/messages': () => json([msg('a1', 'assistant', 'Old chat answer')]),
  'GET /api/chat-sessions/s2/messages': () => json([msg('a2', 'assistant', 'Latest chat answer')]),
}

function renderSheet(ref?: Ref<ChatSheetHandle>, onBusyChange?: (busy: boolean) => void) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ChatSheet ref={ref} tripId={TRIP} canConfirm onClose={() => {}} onBusyChange={onBusyChange} />
    </QueryClientProvider>,
  )
}

const handle = () => ({ current: null as ChatSheetHandle | null })
const box = () => screen.getByRole('textbox', { name: 'Message' })
const newChat = () => screen.getByRole('button', { name: 'New chat' })
const send = async (text: string) => {
  await waitFor(() => expect(box()).toBeEnabled())
  await userEvent.type(box(), text)
  await userEvent.click(screen.getByRole('button', { name: 'Send' }))
}
const done = { message_id: 'r1', limit_reached: false }
const settle = () => act(() => new Promise((r) => setTimeout(r, 30)))

describe('ChatSheet chats', () => {
  it('opens the chat with the latest activity', async () => {
    stubApi({ [SESSIONS]: () => json([older, latest]), ...history })
    renderSheet()
    expect(await screen.findByText('Latest chat answer')).toBeInTheDocument()
    expect(screen.queryByText('Old chat answer')).not.toBeInTheDocument()
  })

  it('New chat shows starters and creates a session only with the first message', async () => {
    const live = liveStream()
    const calls = stubApi({
      [SESSIONS]: () => json([latest]),
      ...history,
      [CREATE]: () => json(session('s9', '2026-11-10T10:00:00Z'), 201),
      'POST /api/chat-sessions/s9/messages': () => live.response,
    })
    renderSheet()
    await screen.findByText('Latest chat answer')
    await userEvent.click(newChat())
    expect(screen.queryByText('Latest chat answer')).not.toBeInTheDocument()
    expect(await screen.findByRole('group', { name: 'Suggestions' })).toBeInTheDocument()
    expect(box()).toHaveFocus()
    expect(calls.filter((c) => c.key === CREATE)).toHaveLength(0)

    await send('Fresh question')
    await waitFor(() => expect(calls.some((c) => c.key === 'POST /api/chat-sessions/s9/messages')).toBe(true))
    expect(calls.filter((c) => c.key === CREATE)).toHaveLength(1)
    live.push('done', done)
    live.close()
  })

  it('switching loads the other chat and resets error, limit notice, markers and preview', async () => {
    const live = liveStream()
    stubApi({ [SESSIONS]: () => json([older, latest]), ...history, 'POST /api/chat-sessions/s2/messages': () => live.response })
    const ref = handle()
    renderSheet(ref)
    await screen.findByText('Latest chat answer')
    await send('more')
    live.push('text', { delta: 'partial' })
    live.push('error', { code: 'X', message: 'Boom happened' })
    live.push('done', { message_id: 'r1', limit_reached: true })
    live.close()
    await screen.findByRole('button', { name: 'Continue' })
    expect(screen.getByRole('alert')).toBeInTheDocument()
    act(() => {
      setPlaceMarkers([{ id: 'p', name: 'P', lat: 1, lon: 2 }])
      setPreview({ added: [], removed: [], movedIds: [], routes: [] })
    })

    act(() => ref.current!.switchChat('s1'))
    expect(await screen.findByText('Old chat answer')).toBeInTheDocument()
    expect(screen.queryByText('Latest chat answer')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Continue' })).not.toBeInTheDocument()
    expect(getSnapshot().places).toBeNull()
    expect(getSnapshot().preview).toBeNull()
  })

  it('keeps reading a running reply after a switch and never shows its late events in the new chat', async () => {
    const live = liveStream()
    const calls = stubApi({ [SESSIONS]: () => json([latest]), ...history, 'POST /api/chat-sessions/s2/messages': () => live.response })
    const busy = vi.fn()
    renderSheet(undefined, busy)
    await screen.findByText('Latest chat answer')
    await send('slow one')
    live.push('text', { delta: 'first' })
    await screen.findByText('first')

    await userEvent.click(newChat())
    const post = calls.find((c) => c.key === 'POST /api/chat-sessions/s2/messages')!
    expect(post.init!.signal!.aborted).toBe(false)
    expect(screen.queryByRole('button', { name: 'Stop generating' })).not.toBeInTheDocument()
    expect(busy).toHaveBeenLastCalledWith(true)

    live.push('text', { delta: ' LATE' })
    live.push('tool', { id: 't', name: 'search_places', status: 'running' })
    live.push('proposal', { message_id: 'r1', summary: 'LATE proposal', ops: [], status: 'pending' })
    live.push('error', { code: 'X', message: 'LATE error' })
    live.push('done', { message_id: 'r1', limit_reached: true })
    await settle()
    expect(screen.queryByText(/LATE|Searching places|slow one/)).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Continue' })).not.toBeInTheDocument()

    live.close()
    await waitFor(() => expect(busy).toHaveBeenLastCalledWith(false))
    expect(post.init!.signal!.aborted).toBe(false)
  })

  it('returning to a chat with a running reply shows it through the recovery', async () => {
    RECOVERY.delays = [10, 10, 10, 10, 10, 10, 10, 10, 10, 10]
    const live = liveStream()
    let running = false
    let finished = false
    stubApi({
      [SESSIONS]: () => json([older, { ...latest, turn_running: running }]),
      ...history,
      'GET /api/chat-sessions/s2/messages': () =>
        json([msg('u', 'user', 'slow one'), ...(finished ? [msg('r1', 'assistant', 'Finished reply')] : [])]),
      'POST /api/chat-sessions/s2/messages': () => live.response,
    })
    const ref = handle()
    renderSheet(ref)
    await screen.findByText('slow one')
    await userEvent.clear(box())
    await send('slow two')
    running = true
    act(() => ref.current!.switchChat('s1'))
    await screen.findByText('Old chat answer')
    act(() => ref.current!.switchChat('s2'))
    expect(await screen.findByRole('img', { name: /Still working/ })).toBeInTheDocument()
    finished = true
    running = false
    expect(await screen.findByText('Finished reply')).toBeInTheDocument()
    live.close()
  })

  it('Stop after returning aborts the detached reply', async () => {
    RECOVERY.delays = [5000]
    const live = liveStream()
    const calls = stubApi({ [SESSIONS]: () => json([older, latest]), ...history, 'POST /api/chat-sessions/s2/messages': () => live.response })
    const ref = handle()
    renderSheet(ref)
    await screen.findByText('Latest chat answer')
    await send('slow')
    act(() => ref.current!.switchChat('s1'))
    await screen.findByText('Old chat answer')
    act(() => ref.current!.switchChat('s2'))
    await userEvent.click(await screen.findByRole('button', { name: 'Stop generating' }))
    expect(calls.find((c) => c.key === 'POST /api/chat-sessions/s2/messages')!.init!.signal!.aborted).toBe(true)
  })

  it('sends the first message to its own chat when the user switches before the session exists', async () => {
    const live = liveStream()
    let create!: (r: Response) => void
    const calls = stubApi({
      [SESSIONS]: () => json([older]),
      ...history,
      [CREATE]: () => new Promise<Response>((r) => (create = r)),
      'POST /api/chat-sessions/s9/messages': () => live.response,
    })
    const ref = handle()
    renderSheet(ref)
    await screen.findByText('Old chat answer')
    await userEvent.click(newChat())
    await send('for the new chat')
    await userEvent.click(newChat())
    await act(async () => create(json(session('s9', '2026-11-10T10:00:00Z'), 201)))
    await waitFor(() => expect(calls.some((c) => c.key === 'POST /api/chat-sessions/s9/messages')).toBe(true))
    live.push('text', { delta: 'LATE' })
    live.push('done', done)
    live.close()
    await settle()
    expect(screen.queryByText(/LATE|for the new chat/)).not.toBeInTheDocument()
    // The late id is not the open chat's: there is nothing to clear here.
    expect(screen.queryByRole('button', { name: 'Clear chat' })).not.toBeInTheDocument()
  })

  it('a slow history load of the previous chat does not overwrite the new one', async () => {
    let load!: (r: Response) => void
    stubApi({ [SESSIONS]: () => json([latest]), 'GET /api/chat-sessions/s2/messages': () => new Promise<Response>((r) => (load = r)) })
    renderSheet()
    await waitFor(() => expect(load).toBeDefined())
    await userEvent.click(newChat())
    await act(async () => load(json([msg('a2', 'assistant', 'Latest chat answer')])))
    await settle()
    expect(screen.queryByText('Latest chat answer')).not.toBeInTheDocument()
  })

  it('keeps an unsent draft when switching', async () => {
    stubApi({ [SESSIONS]: () => json([older, latest]), ...history })
    const ref = handle()
    renderSheet(ref)
    await screen.findByText('Latest chat answer')
    await userEvent.type(box(), 'half a thought')
    await userEvent.click(newChat())
    expect(box()).toHaveValue('half a thought')
    act(() => ref.current!.switchChat('s1'))
    await screen.findByText('Old chat answer')
    expect(box()).toHaveValue('half a thought')
  })

  it('gives a message back when it never arrived and the user had switched away', async () => {
    let fail!: (e: Error) => void
    stubApi({ [SESSIONS]: () => json([]), [CREATE]: () => new Promise<Response>((_, reject) => (fail = reject)) })
    renderSheet()
    await send('do not lose me')
    await userEvent.click(newChat())
    await act(async () => fail(new TypeError('network')))
    await waitFor(() => expect(box()).toHaveValue('do not lose me'))
  })

  const unanswered = {
    ...history,
    'GET /api/chat-sessions/s2/messages': () => json([msg('u', 'user', 'Unanswered question')]),
  }

  it('does not carry an unedited interrupted question into another chat, and restores it on return', async () => {
    stubApi({ [SESSIONS]: () => json([older, latest]), ...unanswered })
    const ref = handle()
    renderSheet(ref)
    await waitFor(() => expect(box()).toHaveValue('Unanswered question'))
    await userEvent.click(newChat())
    expect(box()).toHaveValue('')
    act(() => ref.current!.switchChat('s2'))
    await waitFor(() => expect(box()).toHaveValue('Unanswered question'))
    act(() => ref.current!.switchChat('s1'))
    await screen.findByText('Old chat answer')
    expect(box()).toHaveValue('')
  })

  it('keeps an interrupted question the user has edited', async () => {
    stubApi({ [SESSIONS]: () => json([latest]), ...unanswered })
    renderSheet()
    await waitFor(() => expect(box()).toHaveValue('Unanswered question'))
    await userEvent.type(box(), '!')
    await userEvent.click(newChat())
    expect(box()).toHaveValue('Unanswered question!')
  })

  it('does not carry a question whose reply was cut off during this send into another chat', async () => {
    RECOVERY.delays = [10]
    const live = liveStream()
    let stored: unknown[] = []
    stubApi({
      [SESSIONS]: () => json([latest]),
      'GET /api/chat-sessions/s2/messages': () => json(stored),
      'POST /api/chat-sessions/s2/messages': () => live.response,
    })
    renderSheet()
    await send('cut me off')
    stored = [msg('u', 'user', 'cut me off')]
    live.fail()
    await waitFor(() => expect(box()).toHaveValue('cut me off'))
    await userEvent.click(newChat())
    expect(box()).toHaveValue('')
  })

  const failWithDraft = async (message: string, draft: string) => {
    let fail!: (e: Error) => void
    stubApi({ [SESSIONS]: () => json([]), [CREATE]: () => new Promise<Response>((_, reject) => (fail = reject)) })
    renderSheet()
    await waitFor(() => expect(box()).toBeEnabled())
    fireEvent.change(box(), { target: { value: message } })
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    await userEvent.click(newChat())
    fireEvent.change(box(), { target: { value: draft } })
    await act(async () => fail(new TypeError('network')))
  }

  it('keeps both the draft and an undelivered message of the chat switched away from', async () => {
    await failWithDraft('do not lose me', 'my draft')
    await waitFor(() => expect(box()).toHaveValue('my draft do not lose me'))
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
  })

  it('says so and blocks sending when the composer holds more than a message may', async () => {
    await failWithDraft('a'.repeat(5000), 'b'.repeat(5000))
    await waitFor(() => expect((box() as HTMLInputElement).value).toHaveLength(10001))
    expect(screen.getByText(/too long to send.*8,000/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    fireEvent.change(box(), { target: { value: 'b'.repeat(8000) } })
    expect(screen.queryByText(/too long to send/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
  })

  /** A send whose stream (or POST) drops and whose recovery gives nothing to show, then a switch. */
  const dropWithoutRecovery = async (how: 'capped' | 'offline', accepted: boolean) => {
    RECOVERY.delays = [10]
    const live = liveStream()
    let drop!: (e: Error) => void
    let posted = false
    stubApi({
      [SESSIONS]: () => json([{ ...latest, turn_running: posted && how === 'capped' }]),
      ...history,
      'POST /api/chat-sessions/s2/messages': () => {
        posted = true
        return accepted ? live.response : new Promise<Response>((_, reject) => (drop = reject))
      },
    })
    renderSheet()
    await screen.findByText('Latest chat answer')
    await send('slow question')
    await waitFor(() => expect(posted).toBe(true))
    await settle()
    if (how === 'offline') vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await act(async () => (accepted ? live.fail() : drop(new TypeError('network'))))
    await waitFor(() => expect(box()).toHaveValue('slow question'))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Stop generating' })).not.toBeInTheDocument())
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    act(() => void window.dispatchEvent(new Event('online')))
    await userEvent.click(newChat())
  }

  it.each(['capped', 'offline'] as const)('does not carry a stored question into another chat when the recovery is %s', async (how) => {
    await dropWithoutRecovery(how, true)
    expect(box()).toHaveValue('')
  })

  it.each(['capped', 'offline'] as const)('keeps a never accepted message when the recovery is %s', async (how) => {
    await dropWithoutRecovery(how, false)
    expect(box()).toHaveValue('slow question')
  })

  it("leaves the other chat's question behind when an undelivered message was added to it", async () => {
    let fail!: (e: Error) => void
    stubApi({ [SESSIONS]: () => json([latest]), ...unanswered, [CREATE]: () => new Promise<Response>((_, reject) => (fail = reject)) })
    const ref = handle()
    renderSheet(ref)
    await waitFor(() => expect(box()).toHaveValue('Unanswered question'))
    await userEvent.click(newChat())
    await send('do not lose me')
    act(() => ref.current!.switchChat('s2'))
    await waitFor(() => expect(box()).toHaveValue('Unanswered question'))
    await act(async () => fail(new TypeError('network')))
    await waitFor(() => expect(box()).toHaveValue('Unanswered question do not lose me'))
    await userEvent.click(newChat())
    expect(box()).toHaveValue('do not lose me')
  })

  it('disables New chat offline and shows the offline hint', async () => {
    stubApi({ [SESSIONS]: () => json([latest]), ...history })
    renderSheet()
    await screen.findByText('Latest chat answer')
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    act(() => void window.dispatchEvent(new Event('offline')))
    expect(newChat()).toBeDisabled()
    expect(screen.getByText(/You are offline/)).toBeInTheDocument()
  })

  it('a closed sheet stays mounted while a reply of another chat is still running', async () => {
    const live = liveStream()
    const calls = stubApi({
      'GET /api/ai-settings': () => json({ active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid' }] }),
      [SESSIONS]: () => json([latest]),
      ...history,
      'POST /api/chat-sessions/s2/messages': () => live.response,
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <AssistantLauncher tripId={TRIP} role="owner" selectedDayId={null} />
      </QueryClientProvider>,
    )
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    await screen.findByText('Latest chat answer')
    await send('slow')
    await userEvent.click(newChat())
    await userEvent.click(screen.getByRole('button', { name: 'Back to trip' }))
    await settle()
    const post = calls.find((c) => c.key === 'POST /api/chat-sessions/s2/messages')!
    expect(post.init!.signal!.aborted).toBe(false)
    expect(document.querySelector('.chat-host')).not.toBeNull()
    live.push('done', done)
    live.close()
    await waitFor(() => expect(document.querySelector('.chat-host')).toBeNull())
    expect(post.init!.signal!.aborted).toBe(false)
  })
})

/**
 * Every way a send can end. A text the server stored belongs to its chat and is gone after a switch;
 * one it never took is the user's draft and stays. `reuse` resends a question the history already holds.
 */
describe('ChatSheet put-backs across a switch', () => {
  type How = 'network' | 409 | 429 | 422 | 'drop'
  type Exit = {
    name: string
    /** How the POST (or, for 'drop', the accepted stream) fails; none for Stop. */
    fail?: How
    stop?: 'before' | 'after'
    /** What the recovery meets; by default it reads the history. */
    recovery?: 'capped' | 'offline' | 'reply'
    switchFirst?: boolean
  }
  const Q = 'Where to sleep?'
  const answered = msg('a2', 'assistant', 'Latest chat answer')
  const question = msg('u', 'user', Q)

  const setup = async (reuse: boolean, recovery?: Exit['recovery']) => {
    RECOVERY.delays = [10]
    const server = { stored: reuse ? [question] : [answered], running: false }
    const posts: { live: ReturnType<typeof liveStream>; accept: () => void; answer: (r: Response) => void; drop: () => void }[] = []
    stubApi({
      [SESSIONS]: () => json([{ ...latest, turn_running: server.running }]),
      'GET /api/chat-sessions/s2/messages': () => json(server.stored),
      'POST /api/chat-sessions/s2/messages': (init) => {
        const live = liveStream()
        return new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
          posts.push({
            live,
            accept: () => resolve(live.response),
            answer: resolve,
            drop: () => reject(new TypeError('network')),
          })
        })
      },
    })
    const ref = handle()
    renderSheet(ref)
    await waitFor(() => expect(box()).toHaveValue(reuse ? Q : ''))
    /** Sends Q typed anew, so only the reused bubble can tell that the server has it. */
    const type = async () => {
      await waitFor(() => expect(box()).toBeEnabled())
      fireEvent.change(box(), { target: { value: Q } })
      await userEvent.click(screen.getByRole('button', { name: 'Send' }))
      await settle()
      return posts[posts.length - 1]!
    }
    /** Ends a post as the exit says, moving the server's state along. */
    const end = async (post: (typeof posts)[number], how: How) => {
      if (how === 'drop') {
        post.accept()
        if (!reuse) server.stored = [answered, question]
        await settle()
      }
      if (recovery === 'reply') server.stored = [...server.stored, msg('r1', 'assistant', 'Stored reply')]
      server.running = recovery === 'capped'
      if (recovery === 'offline') vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
      await act(async () => {
        if (how === 'drop') post.live.fail()
        else if (how === 'network') post.drop()
        else post.answer(json({ code: 'x', message: 'Refused' }, how))
      })
    }
    const idle = async () => {
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Stop generating' })).not.toBeInTheDocument())
      await settle()
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
      act(() => void window.dispatchEvent(new Event('online')))
    }
    return { server, ref, type, end, idle }
  }

  // [exit, composer in the same chat (fresh send), composer after New chat (fresh send)]
  // A resent question (reuse) is stored whatever happens: it always leaves with its chat.
  const exits: [Exit, string, string][] = [
    [{ name: 'network failure before acceptance', fail: 'network' }, Q, Q],
    [{ name: 'a 409', fail: 409 }, Q, Q],
    [{ name: 'a 429', fail: 429 }, Q, Q],
    [{ name: 'another 4xx', fail: 422 }, Q, Q],
    [{ name: 'network failure, capped recovery', fail: 'network', recovery: 'capped' }, Q, Q],
    [{ name: 'network failure while offline', fail: 'network', recovery: 'offline' }, Q, Q],
    [{ name: 'a drop after acceptance, no reply found', fail: 'drop' }, Q, ''],
    [{ name: 'a drop after acceptance, reply found', fail: 'drop', recovery: 'reply' }, '', ''],
    [{ name: 'a drop after acceptance, capped recovery', fail: 'drop', recovery: 'capped' }, Q, ''],
    [{ name: 'a drop after acceptance while offline', fail: 'drop', recovery: 'offline' }, Q, ''],
    [{ name: 'Stop before acceptance', stop: 'before' }, '', Q],
    [{ name: 'Stop after acceptance', stop: 'after' }, '', ''],
    [{ name: 'network failure after switching away', fail: 'network', switchFirst: true }, '', Q],
    [{ name: 'a 429 after switching away', fail: 429, switchFirst: true }, '', Q],
    [{ name: 'a drop after switching away', fail: 'drop', switchFirst: true }, '', ''],
  ]
  const rows = exits.flatMap(([exit, here, after]) => [
    { ...exit, reuse: false, here, after },
    { ...exit, reuse: true, here: exit.switchFirst ? '' : here, after: '' },
  ])

  it.each(rows)('$name (reuse: $reuse)', async ({ reuse, fail, stop, recovery, switchFirst, here, after }) => {
    const chat = await setup(reuse, recovery)
    const post = await chat.type()
    if (stop) {
      if (stop === 'after') await act(async () => post.accept())
      await userEvent.click(screen.getByRole('button', { name: 'Stop generating' }))
    } else {
      if (switchFirst) await userEvent.click(newChat())
      await chat.end(post, fail!)
    }
    await chat.idle()
    if (!switchFirst) {
      expect(box()).toHaveValue(here)
      await userEvent.click(newChat())
    }
    expect(box()).toHaveValue(after)
  })

  it('does not carry the restored question away after sending it unedited failed', async () => {
    const chat = await setup(true)
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    await settle()
    chat.server.stored = [question]
    await userEvent.click(newChat())
    expect(box()).toHaveValue('')
  })

  it('keeps a stored question with its chat when it is sent again after a capped recovery', async () => {
    const chat = await setup(false, 'capped')
    await chat.end(await chat.type(), 'drop')
    await chat.idle()
    expect(box()).toHaveValue(Q)
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    await settle()
    // The bubble is gone and the chat is still busy elsewhere: only the composer knew that Q is stored.
    await userEvent.click(newChat())
    expect(box()).toHaveValue('')
  })

  it.each([
    ['before', Q],
    ['after', ''],
  ] as const)('after Stop %s acceptance, a failed resend leaves %j for another chat', async (when, after) => {
    const chat = await setup(false)
    const first = await chat.type()
    if (when === 'after') await act(async () => first.accept())
    await userEvent.click(screen.getByRole('button', { name: 'Stop generating' }))
    if (when === 'after') await act(async () => first.live.fail()) // as fetch does on abort
    await chat.end(await chat.type(), 429)
    await chat.idle()
    expect(box()).toHaveValue(Q)
    await userEvent.click(newChat())
    expect(box()).toHaveValue(after)
  })

  it('adds a stopped, never accepted question after the draft when switching', async () => {
    const chat = await setup(false)
    await chat.type()
    await userEvent.click(screen.getByRole('button', { name: 'Stop generating' }))
    fireEvent.change(box(), { target: { value: 'my draft' } })
    await userEvent.click(newChat())
    expect(box()).toHaveValue(`my draft ${Q}`)
  })

  it('does not take a stored question along when it was sent again and stopped', async () => {
    const chat = await setup(false, 'capped')
    await chat.end(await chat.type(), 'drop')
    await chat.idle()
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    await settle()
    await userEvent.click(screen.getByRole('button', { name: 'Stop generating' }))
    await userEvent.click(newChat())
    expect(box()).toHaveValue('')
  })

  it.each([
    ['recovery', 'drop', 'my draft'],
    ['recovery', 'network', `my draft ${Q}`],
    ['error', 429, `my draft ${Q}`],
  ] as const)('keeps a draft typed during the reply (%s branch, %s)', async (_branch, how, after) => {
    const chat = await setup(false)
    const post = await chat.type()
    fireEvent.change(box(), { target: { value: 'my draft' } })
    await chat.end(post, how)
    await chat.idle()
    expect(box()).toHaveValue(`my draft ${Q}`)
    await userEvent.click(newChat())
    expect(box()).toHaveValue(after)
  })
})
