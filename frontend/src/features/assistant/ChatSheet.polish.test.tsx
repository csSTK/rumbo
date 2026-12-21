import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatSheet } from './ChatSheet'
import { liveStream, stubApi } from './testUtil'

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
const history = () => [
  msg({ id: 'u', role: 'user', content: [{ type: 'text', text: 'Plan day 1' }] }),
  msg({ id: 'a', content: [{ type: 'text', text: 'Sure **thing**' }] }),
]

function renderSheet() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ChatSheet tripId={TRIP} canConfirm onClose={() => {}} />
    </QueryClientProvider>,
  )
}

const send = async (text: string) => {
  const box = await screen.findByRole('textbox', { name: 'Message' })
  await waitFor(() => expect(box).toBeEnabled())
  await userEvent.type(box, text)
  await userEvent.click(screen.getByRole('button', { name: 'Send' }))
}

const loaded = {
  [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
  'GET /api/chat-sessions/s1/messages': () => json(history()),
}

describe('ChatSheet polish', () => {
  it('shows a neutral route phrase while a route leg is checked, without driving wording', async () => {
    const live = liveStream()
    stubApi({ ...loaded, 'POST /api/chat-sessions/s1/messages': () => live.response })
    renderSheet()
    await send('how far?')
    live.push('tool', { id: 't1', name: 'get_route_leg', status: 'running' })
    expect(await screen.findByText('Checking the route…')).toBeInTheDocument()
    expect(screen.queryByText(/drive/i)).not.toBeInTheDocument()
    live.push('done', { message_id: 'a1', limit_reached: false })
    live.close()
  })

  it('shows a friendly phrase for a running tool, never its name', async () => {
    const live = liveStream()
    stubApi({ ...loaded, 'POST /api/chat-sessions/s1/messages': () => live.response })
    renderSheet()
    await send('go')
    live.push('tool', { id: 't1', name: 'get_budget_summary', status: 'running' })
    expect(await screen.findByText('Checking the budget…')).toBeInTheDocument()
    expect(screen.queryByText(/get_budget_summary/)).not.toBeInTheDocument()
    live.push('tool', { id: 't2', name: 'some_future_tool', status: 'running' })
    expect(await screen.findByText('Working…')).toBeInTheDocument()
    live.push('done', { message_id: 'a1', limit_reached: false })
    live.close()
  })

  it('Stop aborts the stream, keeps the partial reply and re-enables input', async () => {
    const live = liveStream()
    let signal: AbortSignal | null | undefined
    stubApi({
      ...loaded,
      'POST /api/chat-sessions/s1/messages': (init) => {
        signal = init?.signal
        return live.response
      },
    })
    renderSheet()
    await send('go')
    live.push('text', { delta: 'Partial answer' })
    await screen.findByText('Partial answer')
    await userEvent.click(screen.getByRole('button', { name: 'Stop generating' }))
    expect(signal?.aborted).toBe(true)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Stop generating' })).not.toBeInTheDocument())
    expect(screen.getByText('Partial answer')).toBeInTheDocument()
    const box = screen.getByRole('textbox', { name: 'Message' })
    expect(box).toBeEnabled()
    await userEvent.type(box, 'again')
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('Copy writes the reply as plain text to the clipboard and confirms', async () => {
    stubApi(loaded)
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    renderSheet()
    await screen.findByText('thing')
    await userEvent.click(await screen.findByRole('button', { name: 'Copy reply' }))
    expect(writeText).toHaveBeenCalledWith('Sure thing')
    const status = await screen.findByRole('status')
    await waitFor(() => expect(status).toHaveTextContent('Copied'))
  })

  it('Retry sends the last user message again after a finished reply', async () => {
    const calls = stubApi({
      ...loaded,
      'POST /api/chat-sessions/s1/messages': () => new Response('', { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    })
    renderSheet()
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    const post = calls.find((c) => c.key === 'POST /api/chat-sessions/s1/messages')!
    expect(JSON.parse(post.init!.body as string)).toMatchObject({ text: 'Plan day 1' })
  })

  it('Retry is offered after an error event', async () => {
    const live = liveStream()
    stubApi({ ...loaded, 'POST /api/chat-sessions/s1/messages': () => live.response })
    renderSheet()
    await send('hello')
    live.push('error', { code: 'AI_PROVIDER_ERROR', message: 'x' })
    live.close()
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Try again' }).length).toBeGreaterThan(0))
  })

  it('Clear chat deletes the session only after confirming, then starts empty', async () => {
    const calls = stubApi({ ...loaded, 'DELETE /api/chat-sessions/s1': () => new Response(null, { status: 204 }) })
    renderSheet()
    await screen.findByText('Plan day 1')
    await userEvent.click(screen.getByRole('button', { name: 'Clear chat' }))
    expect(calls.some((c) => c.key === 'DELETE /api/chat-sessions/s1')).toBe(false)
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.getByText('Plan day 1')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Clear chat' }))
    await userEvent.click(screen.getByRole('button', { name: 'Delete conversation' }))
    await waitFor(() => expect(calls.some((c) => c.key === 'DELETE /api/chat-sessions/s1')).toBe(true))
    await waitFor(() => expect(screen.queryByText('Plan day 1')).not.toBeInTheDocument())
  })

  it('offers no Continue when the answer did not hit the limit', async () => {
    const live = liveStream()
    stubApi({ ...loaded, 'POST /api/chat-sessions/s1/messages': () => live.response })
    renderSheet()
    await screen.findByText('Plan day 1')
    expect(screen.queryByRole('button', { name: 'Continue' })).not.toBeInTheDocument()
    await send('go')
    live.push('done', { message_id: 'a1', limit_reached: false })
    live.close()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled())
    expect(screen.queryByRole('button', { name: 'Continue' })).not.toBeInTheDocument()
  })

  it('shows Continue after limit_reached and sends the continue prompt', async () => {
    const first = liveStream()
    const second = liveStream()
    const queue = [first, second]
    const calls = stubApi({ ...loaded, 'POST /api/chat-sessions/s1/messages': () => queue.shift()!.response })
    renderSheet()
    await send('go')
    first.push('text', { delta: 'Long' })
    first.push('done', { message_id: 'a1', limit_reached: true })
    first.close()
    await userEvent.click(await screen.findByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(calls.filter((c) => c.key === 'POST /api/chat-sessions/s1/messages')).toHaveLength(2))
    const post = calls.filter((c) => c.key === 'POST /api/chat-sessions/s1/messages')[1]
    expect(JSON.parse(post.init!.body as string).text).toBe('Please continue.')
    expect(screen.queryByRole('button', { name: 'Continue' })).not.toBeInTheDocument()
    second.push('done', { message_id: 'a2', limit_reached: false })
    second.close()
  })

  it('offers no Retry when the send failed before any event (the text is back in the composer)', async () => {
    stubApi({
      ...loaded,
      'POST /api/chat-sessions/s1/messages': () => json({ code: 'AI_RATE_LIMITED', message: 'slow down' }, 429),
    })
    renderSheet()
    await screen.findByText('Plan day 1')
    await send('new question')
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('new question')
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
  })

  it('keeps a persistent polite live region for the tool status', async () => {
    const live = liveStream()
    stubApi({ ...loaded, 'POST /api/chat-sessions/s1/messages': () => live.response })
    const { container } = renderSheet()
    await screen.findByText('Plan day 1')
    const region = container.querySelector('.chat__tool')
    expect(region).toHaveAttribute('aria-live', 'polite')
    expect(region).toHaveTextContent('')
    await send('go')
    live.push('tool', { id: 't1', name: 'get_trip', status: 'running' })
    await waitFor(() => expect(region).toHaveTextContent('Reading the trip…'))
    expect(container.querySelector('.chat__tool')).toBe(region)
    live.push('text', { delta: 'x' })
    await waitFor(() => expect(region).toHaveTextContent(''))
    live.push('done', { message_id: 'a1', limit_reached: false })
    live.close()
  })

  it('Escape closes only the clear confirm, and Cancel returns focus to the Clear button', async () => {
    stubApi(loaded)
    const onClose = vi.fn()
    const client = new QueryClient()
    render(
      <QueryClientProvider client={client}>
        <ChatSheet tripId={TRIP} canConfirm onClose={onClose} />
      </QueryClientProvider>,
    )
    await screen.findByText('Plan day 1')
    await userEvent.click(screen.getByRole('button', { name: 'Clear chat' }))
    await userEvent.keyboard('{Escape}')
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Delete conversation' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Clear chat' })).toHaveFocus()
    await userEvent.click(screen.getByRole('button', { name: 'Clear chat' }))
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('button', { name: 'Clear chat' })).toHaveFocus()
    await userEvent.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('returns focus to the Clear button when deleting fails', async () => {
    stubApi({ ...loaded, 'DELETE /api/chat-sessions/s1': () => json({ code: 'x', message: 'no' }, 500) })
    renderSheet()
    await screen.findByText('Plan day 1')
    await userEvent.click(screen.getByRole('button', { name: 'Clear chat' }))
    await userEvent.click(screen.getByRole('button', { name: 'Delete conversation' }))
    expect(await screen.findByText('Could not delete the conversation.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Clear chat' })).toHaveFocus()
  })

  it('announces Copied again on a second copy', async () => {
    stubApi(loaded)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockResolvedValue(undefined) }, configurable: true })
    renderSheet()
    const status = (await screen.findAllByRole('status'))[0]
    const seen: string[] = []
    new MutationObserver(() => seen.push(status.textContent ?? '')).observe(status, { childList: true, characterData: true, subtree: true })
    const copy = await screen.findByRole('button', { name: 'Copy reply' })
    await userEvent.click(copy)
    await waitFor(() => expect(seen.filter((x) => x === 'Copied')).toHaveLength(1))
    await userEvent.click(copy)
    await waitFor(() => expect(seen.filter((x) => x === 'Copied')).toHaveLength(2))
  })
})

describe('ChatSheet status region', () => {
  it('announces the reply as rendered, without markdown markers or URLs', async () => {
    const live = liveStream()
    stubApi({ ...loaded, 'POST /api/chat-sessions/s1/messages': () => live.response })
    renderSheet()
    await send('go')
    live.push('text', { delta: 'Try [de.trip.com](https://de.trip.com) for **bold** deals' })
    live.push('done', { message_id: 'a1', limit_reached: false })
    live.close()
    const status = (await screen.findAllByRole('status')).find((el) => el.classList.contains('visually-hidden'))!
    await waitFor(() => expect(status).toHaveTextContent('Try de.trip.com for bold deals'))
    expect(status.textContent).not.toMatch(/\]\(|\*\*|https:\/\//)
  })
})
