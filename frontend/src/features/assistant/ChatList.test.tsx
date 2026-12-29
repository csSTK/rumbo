import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type Ref } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { seedItinerary } from '../trips/testSeed'
import { ChatSheet, type ChatSheetHandle, RECOVERY } from './ChatSheet'
import { liveStream, stubApi } from './testUtil'

const defaultRecoveryDelays = RECOVERY.delays
const TRIP = 'trip-1'
const SESSIONS = `GET /api/trips/${TRIP}/chat-sessions`
const json = (b: unknown, status = 200) => Response.json(b, { status })
const session = (id: string, at: string, title: string | null, over: Record<string, unknown> = {}) => ({
  id,
  trip_id: TRIP,
  title,
  created_at: at,
  last_message_at: at,
  ...over,
})
const msg = (id: string, role: 'user' | 'assistant', text: string) => ({
  id,
  role,
  content: [{ type: 'text', text }],
  proposal: null,
  proposal_status: null,
  created_at: 'x',
})
const packing = session('s1', '2026-11-01T10:00:00Z', 'Packing')
const food = session('s2', '2026-11-09T10:00:00Z', 'Food')
const untitled = session('s0', '2026-10-01T10:00:00Z', null)

/** A server with chats that delete and rename for real. */
function server(over: Parameters<typeof stubApi>[0] = {}, initial = [packing, food, untitled]) {
  const chats = initial.map((c) => ({ ...c }))
  const handlers: Parameters<typeof stubApi>[0] = {
    [SESSIONS]: () => json(chats),
    'GET /api/chat-sessions/s0/messages': () => json([msg('a0', 'assistant', 'Untitled answer')]),
    'GET /api/chat-sessions/s1/messages': () => json([msg('a1', 'assistant', 'Packing answer')]),
    'GET /api/chat-sessions/s2/messages': () => json([msg('a2', 'assistant', 'Food answer')]),
  }
  for (const c of initial) {
    handlers[`DELETE /api/chat-sessions/${c.id}`] = () => {
      chats.splice(chats.findIndex((x) => x.id === c.id), 1)
      return new Response(null, { status: 204 })
    }
    handlers[`PATCH /api/chat-sessions/${c.id}`] = (init) => {
      const found = chats.find((x) => x.id === c.id)!
      found.title = JSON.parse(init!.body as string).title
      return json(found)
    }
  }
  return stubApi({ ...handlers, ...over })
}

beforeEach(async () => {
  await seedItinerary({ id: TRIP, title: 'T', start_date: null }, 'owner', [])
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  RECOVERY.delays = defaultRecoveryDelays
  window.history.replaceState(null, '')
})

async function renderSheet({ ref, onClose = () => {}, language = 'en' as 'en' | 'de', onBusyChange }: { ref?: Ref<ChatSheetHandle>; onClose?: () => void; language?: 'en' | 'de'; onBusyChange?: (b: boolean) => void } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return renderWithI18n(
    <QueryClientProvider client={client}>
      <ChatSheet ref={ref} tripId={TRIP} canConfirm onClose={onClose} onBusyChange={onBusyChange} />
    </QueryClientProvider>,
    { language },
  )
}

const opener = () => screen.getByRole('button', { name: 'Your chats' })
const box = () => screen.getByRole('textbox', { name: 'Message' })
const list = () => screen.getByRole('list', { name: 'Chats' })
const rows = () => within(list()).getAllByRole('listitem')
const row = (name: RegExp) => within(list()).getByRole('button', { name })
const openList = async () => {
  await userEvent.click(opener())
  await screen.findByRole('list', { name: 'Chats' })
}
const pick = async (title: string, menuItem: 'Rename' | 'Delete') => {
  await userEvent.click(screen.getByRole('button', { name: `More for ${title}` }))
  await userEvent.click(screen.getByRole('menuitem', { name: menuItem }))
}
const setOnline = (online: boolean) => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online)
  act(() => void window.dispatchEvent(new Event(online ? 'online' : 'offline')))
}
const deletes = (calls: { key: string }[]) => calls.filter((c) => c.key.startsWith('DELETE ')).map((c) => c.key)
const settle = () => act(() => new Promise((r) => setTimeout(r, 30)))
const send = async (text: string) => {
  await waitFor(() => expect(box()).toBeEnabled())
  fireEvent.change(box(), { target: { value: text } })
  await userEvent.click(screen.getByRole('button', { name: 'Send' }))
}

describe('chat list', () => {
  it('lists the chats of this trip newest first with a dated fallback title and marks the open one', async () => {
    const calls = server()
    await renderSheet()
    await screen.findByText('Food answer')
    await openList()
    expect(calls.filter((c) => c.key === SESSIONS).length).toBeGreaterThan(1) // refreshed on open
    const items = rows()
    expect(items).toHaveLength(3)
    expect(items[0]).toHaveTextContent('Food')
    expect(items[1]).toHaveTextContent('Packing')
    expect(items[2]).toHaveTextContent(/Chat from 10\/1\/26/)
    expect(items[0]).toHaveTextContent(/11\/9\/26/)
    expect(row(/^Food/)).toHaveAttribute('aria-current', 'true')
    expect(row(/^Packing/)).not.toHaveAttribute('aria-current')
  })

  it('opens the picked chat, announces it and puts the focus in the composer', async () => {
    server()
    const { container } = await renderSheet()
    await screen.findByText('Food answer')
    await openList()
    await userEvent.click(row(/^Packing/))
    expect(await screen.findByText('Packing answer')).toBeInTheDocument()
    expect(screen.queryByRole('list', { name: 'Chats' })).not.toBeInTheDocument()
    expect(container.querySelector('[data-announce="chat"]')).toHaveTextContent('Opened chat Packing')
    await waitFor(() => expect(box()).toHaveFocus())
  })

  it('picking the open chat goes back to the composer', async () => {
    server()
    await renderSheet()
    await screen.findByText('Food answer')
    await openList()
    await userEvent.click(row(/^Food/))
    await waitFor(() => expect(box()).toHaveFocus())
  })

  it('keeps focus in the header when the opened chat is still answering', async () => {
    server({ [SESSIONS]: () => json([food, { ...packing, turn_running: true }]) })
    const { container } = await renderSheet()
    await screen.findByText('Food answer')
    await openList()
    await userEvent.click(row(/^Packing/))
    await screen.findByRole('img', { name: /Still working/ })
    expect(opener()).toHaveFocus()
    expect(container.querySelector('[data-announce="chat"]')).toHaveTextContent('Opened chat Packing')
  })

  it('closes the list before the chat with the back button, Escape and browser back, and returns focus to the opener', async () => {
    server()
    const onClose = vi.fn()
    await renderSheet({ onClose })
    await screen.findByText('Food answer')
    const listGone = () => waitFor(() => expect(screen.queryByRole('list', { name: 'Chats' })).not.toBeInTheDocument())

    await openList()
    await userEvent.click(screen.getByRole('button', { name: 'Back to chat' }))
    await listGone()
    expect(opener()).toHaveFocus()

    await openList()
    await userEvent.keyboard('{Escape}')
    await listGone()
    expect(opener()).toHaveFocus()

    await openList()
    await settle() // the pops of the closes above are done
    await act(async () => window.history.back())
    await listGone()
    expect(opener()).toHaveFocus()
    expect(onClose).not.toHaveBeenCalled()

    await userEvent.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('renames a chat and saves the new title', async () => {
    const calls = server()
    await renderSheet()
    await screen.findByText('Food answer')
    await openList()
    await pick('Packing', 'Rename')
    const field = screen.getByRole('textbox', { name: 'Chat name' })
    expect(field).toHaveFocus()
    expect(field).toHaveValue('Packing')
    expect(field).toHaveAttribute('maxlength', '200')
    await userEvent.clear(field)
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    await userEvent.type(field, '  Gear  ')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await within(list()).findByRole('button', { name: /^Gear/ })).toBeInTheDocument()
    const patch = calls.find((c) => c.key === 'PATCH /api/chat-sessions/s1')!
    expect(JSON.parse(patch.init!.body as string)).toEqual({ title: 'Gear' })
    expect(screen.getByRole('button', { name: 'More for Gear' })).toHaveFocus()
  })

  it('keeps the old title and says so when the server refuses the rename', async () => {
    server({ 'PATCH /api/chat-sessions/s1': () => json({ code: 'x', message: 'no' }, 500) })
    await renderSheet()
    await screen.findByText('Food answer')
    await openList()
    await pick('Packing', 'Rename')
    await userEvent.type(screen.getByRole('textbox', { name: 'Chat name' }), ' gear{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not rename the chat.')
    expect(row(/^Packing/)).toBeInTheDocument()
    expect(within(list()).queryByText(/Packing gear/)).not.toBeInTheDocument()
  })

  it('Escape in the rename field cancels the edit and keeps the list open', async () => {
    const calls = server()
    await renderSheet()
    await screen.findByText('Food answer')
    await openList()
    await pick('Packing', 'Rename')
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('textbox', { name: 'Chat name' })).not.toBeInTheDocument()
    expect(list()).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'More for Packing' })).toHaveFocus()
    expect(calls.some((c) => c.key.startsWith('PATCH'))).toBe(false)
  })

  it('deletes only the chosen chat, after a confirm', async () => {
    const calls = server()
    await renderSheet()
    await screen.findByText('Food answer')
    await openList()
    await pick('Packing', 'Delete')
    const confirm = screen.getByRole('group', { name: 'Delete “Packing”?' })
    expect(deletes(calls)).toEqual([])
    await userEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('group', { name: 'Delete “Packing”?' })).not.toBeInTheDocument()
    expect(deletes(calls)).toEqual([])
    await pick('Packing', 'Delete')
    await userEvent.click(screen.getByRole('button', { name: 'Delete chat' }))
    await waitFor(() => expect(rows()).toHaveLength(2))
    expect(deletes(calls)).toEqual(['DELETE /api/chat-sessions/s1'])
    expect(row(/^Food/)).toHaveAttribute('aria-current', 'true')
  })

  it('keeps the chat and says so when deleting fails', async () => {
    server({ 'DELETE /api/chat-sessions/s1': () => json({ code: 'x', message: 'no' }, 500) })
    await renderSheet()
    await screen.findByText('Food answer')
    await openList()
    await pick('Packing', 'Delete')
    await userEvent.click(screen.getByRole('button', { name: 'Delete chat' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not delete the chat.')
    expect(rows()).toHaveLength(3)
  })

  it('deleting the open chat opens the next most recent one and keeps the draft', async () => {
    server()
    await renderSheet()
    await screen.findByText('Food answer')
    fireEvent.change(box(), { target: { value: 'half a thought' } })
    await openList()
    await pick('Food', 'Delete')
    await userEvent.click(screen.getByRole('button', { name: 'Delete chat' }))
    await waitFor(() => expect(row(/^Packing/)).toHaveAttribute('aria-current', 'true'))
    await userEvent.click(screen.getByRole('button', { name: 'Back to chat' }))
    expect(await screen.findByText('Packing answer')).toBeInTheDocument()
    expect(screen.queryByText('Food answer')).not.toBeInTheDocument()
    expect(box()).toHaveValue('half a thought')
  })

  it('deleting the last chat leaves the empty chat', async () => {
    server({}, [food])
    await renderSheet()
    await screen.findByText('Food answer')
    await openList()
    await pick('Food', 'Delete')
    await userEvent.click(screen.getByRole('button', { name: 'Delete chat' }))
    expect(await screen.findByText('No chats yet.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Back to chat' })).toHaveFocus()
    await userEvent.click(screen.getByRole('button', { name: 'Back to chat' }))
    expect(screen.queryByText('Food answer')).not.toBeInTheDocument()
    expect(await screen.findByRole('group', { name: 'Suggestions' })).toBeInTheDocument()
  })

  it('does not carry a stored question of the deleted chat into the next one', async () => {
    server({ 'GET /api/chat-sessions/s2/messages': () => json([msg('u', 'user', 'Unanswered question')]) })
    await renderSheet()
    await waitFor(() => expect(box()).toHaveValue('Unanswered question'))
    await openList()
    await pick('Food', 'Delete')
    await userEvent.click(screen.getByRole('button', { name: 'Delete chat' }))
    await waitFor(() => expect(row(/^Packing/)).toHaveAttribute('aria-current', 'true'))
    await userEvent.click(screen.getByRole('button', { name: 'Back to chat' }))
    await screen.findByText('Packing answer')
    expect(box()).toHaveValue('')
  })

  it('deleting a chat with a running reply aborts it and leaves no working state', async () => {
    const live = liveStream()
    const calls = server({ 'POST /api/chat-sessions/s2/messages': () => live.response })
    const busy = vi.fn()
    await renderSheet({ onBusyChange: busy })
    await screen.findByText('Food answer')
    await send('slow')
    live.push('text', { delta: 'thinking' })
    await openList()
    await pick('Food', 'Delete')
    await userEvent.click(screen.getByRole('button', { name: 'Delete chat' }))
    await waitFor(() => expect(row(/^Packing/)).toHaveAttribute('aria-current', 'true'))
    const post = calls.find((c) => c.key === 'POST /api/chat-sessions/s2/messages')!
    expect(post.init!.signal!.aborted).toBe(true)
    live.fail() // as fetch does on abort
    await userEvent.click(screen.getByRole('button', { name: 'Back to chat' }))
    await screen.findByText('Packing answer')
    expect(screen.queryByRole('button', { name: 'Stop generating' })).not.toBeInTheDocument()
    await waitFor(() => expect(busy).toHaveBeenLastCalledWith(false))
  })

  it('disables rename, delete and switching offline and says why', async () => {
    server()
    await renderSheet()
    await screen.findByText('Food answer')
    await openList()
    setOnline(false)
    expect(screen.getByRole('button', { name: 'More for Packing' })).toBeDisabled()
    expect(row(/^Packing/)).toBeDisabled()
    expect(screen.getByText('Renaming, deleting and switching chats need a connection.')).toBeInTheDocument()
  })

  it('shows a load error with a working Try again', async () => {
    let calls = 0
    server({ [SESSIONS]: () => (++calls === 2 ? json({ code: 'x', message: 'x' }, 502) : json([food])) })
    await renderSheet()
    await screen.findByText('Food answer')
    await userEvent.click(opener())
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load your chats.')
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('list', { name: 'Chats' })).toBeInTheDocument()
  })

  it('offers no way to delete all chats at once', async () => {
    server()
    await renderSheet()
    await screen.findByText('Food answer')
    expect(screen.queryByRole('button', { name: /clear/i })).not.toBeInTheDocument()
    await openList()
    expect(screen.queryByRole('button', { name: /clear|delete all/i })).not.toBeInTheDocument()
  })

  it('shows the list in German', async () => {
    server()
    await renderSheet({ language: 'de' })
    await screen.findByText('Food answer')
    await userEvent.click(screen.getByRole('button', { name: 'Deine Chats' }))
    expect(await screen.findByRole('list', { name: 'Chats' })).toHaveTextContent('Chat vom')
    expect(screen.getByRole('button', { name: 'Zurück zum Chat' })).toBeInTheDocument()
  })
})

describe('Stop on a reply that was left and returned to', () => {
  const posted = async (accept: boolean) => {
    RECOVERY.delays = [5000]
    const live = liveStream()
    const ref = { current: null as ChatSheetHandle | null }
    server({
      'POST /api/chat-sessions/s2/messages': (init) =>
        accept
          ? live.response
          : new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))),
    })
    await renderSheet({ ref })
    await screen.findByText('Food answer')
    await send('slow question')
    await settle()
    act(() => ref.current!.switchChat('s1'))
    await screen.findByText('Packing answer')
    act(() => ref.current!.switchChat('s2'))
    await userEvent.click(await screen.findByRole('button', { name: 'Stop generating' }))
    await settle()
  }

  it('gives a text the server never accepted back to the composer', async () => {
    await posted(false)
    expect(box()).toHaveValue('slow question')
  })

  it('leaves an accepted question with its chat', async () => {
    await posted(true)
    expect(box()).toHaveValue('')
  })
})
