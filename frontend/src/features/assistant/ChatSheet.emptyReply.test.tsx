import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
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
const json = (b: unknown) => Response.json(b)
const msg = (over: Record<string, unknown>) => ({
  id: 'm',
  role: 'assistant',
  content: [{ type: 'text', text: 'hi' }],
  proposal: null,
  proposal_status: null,
  created_at: 'x',
  ...over,
})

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

const base = (messages: unknown[] = []) => ({
  [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
  'GET /api/chat-sessions/s1/messages': () => json(messages),
})

describe('ChatSheet replies without text', () => {
  it('shows a visible message when a turn ends without text or proposal', async () => {
    const live = liveStream()
    stubApi({ ...base(), 'POST /api/chat-sessions/s1/messages': () => live.response })
    renderSheet()
    await send('hello there')
    live.push('done', { message_id: 'a1', limit_reached: false, cut_off: false })
    live.close()
    expect(await screen.findByRole('alert')).toHaveTextContent('The assistant sent no reply. Try again or rephrase.')
    expect(screen.getByText('hello there')).toBeInTheDocument()
  })

  const NO_REPLY = 'The assistant sent no reply. Try again or rephrase.'
  const cafe = { place_id: 'p1', name: 'Cafe Alfama', category: 'cafe', lat: 2.1, lon: 1, opening_hours: null }
  const tr = [
    {
      query: { kind: 'flight', from: { name: 'Lisbon', lat: 1, lon: 2 }, to: { name: 'Porto', lat: 3, lon: 4 }, place: null, depart_date: '2027-05-01', return_date: null, check_in: null, check_out: null, travellers: null },
      mode: 'web',
      reason: null,
      error: null,
      results: [{ kind: 'flight', title: 'TAP TP1932', provider: 'TAP', depart_at: '2027-05-01T09:30', arrive_at: null, check_in: null, check_out: null, price: 89, currency: 'EUR', price_is_estimate: true, url: 'https://www.flytap.com/x' }],
    },
  ]

  it('treats a whitespace-only streamed reply like an empty one: no bubble and no Copy', async () => {
    const live = liveStream()
    stubApi({ ...base(), 'POST /api/chat-sessions/s1/messages': () => live.response })
    renderSheet()
    await send('hello there')
    live.push('text', { delta: ' \n ' })
    live.push('done', { message_id: 'a1', limit_reached: false, cut_off: false })
    live.close()
    expect(await screen.findByRole('alert')).toHaveTextContent('The assistant sent no reply. Try again or rephrase.')
    expect(screen.queryByRole('button', { name: 'Copy reply' })).not.toBeInTheDocument()
    expect(document.querySelector('.chat__bubble--md')).toBeNull()
    // Only the question is left: an empty assistant item would be announced by screen readers.
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Conversation' })).getAllByRole('listitem')).toHaveLength(1))
  })

  it('announces the proposal summary when only whitespace came before the proposal', async () => {
    const live = liveStream()
    stubApi({ ...base(), 'POST /api/chat-sessions/s1/messages': () => live.response })
    renderSheet()
    await send('add sintra')
    live.push('text', { delta: ' \n\n ' })
    live.push('proposal', { message_id: 'a1', summary: 'Add a stop in Sintra', ops: [{ op: 'add_stop', label: 'Add Sintra' }], status: 'pending' })
    live.push('done', { message_id: 'a1', limit_reached: false, cut_off: false })
    live.close()
    await waitFor(() => expect(document.querySelector('.visually-hidden[aria-live]')).toHaveTextContent('Add a stop in Sintra'))
  })

  it('shows no error when the reply has only travel results', async () => {
    const live = liveStream()
    stubApi({ ...base(), 'POST /api/chat-sessions/s1/messages': () => live.response })
    renderSheet()
    await send('flights')
    live.push('done', { message_id: 'a1', limit_reached: false, cut_off: false, places: [], travel_results: tr })
    live.close()
    expect(await screen.findByText('TAP TP1932')).toBeInTheDocument()
    expect(screen.queryByText(NO_REPLY)).not.toBeInTheDocument()
  })

  it('shows no error when the reply has only places', async () => {
    const live = liveStream()
    stubApi({ ...base(), 'POST /api/chat-sessions/s1/messages': () => live.response })
    renderSheet()
    await send('cafes')
    live.push('done', { message_id: 'a1', limit_reached: false, cut_off: false, places: [cafe], travel_results: [] })
    live.close()
    expect(await screen.findByText('Cafe Alfama')).toBeInTheDocument()
    expect(screen.queryByText(NO_REPLY)).not.toBeInTheDocument()
  })

  it('shows the cut-off note and no error when a cut-off reply has no text', async () => {
    const live = liveStream()
    stubApi({ ...base(), 'POST /api/chat-sessions/s1/messages': () => live.response })
    renderSheet()
    await send('long one')
    live.push('done', { message_id: 'a1', limit_reached: false, cut_off: true, places: [], travel_results: [] })
    live.close()
    expect(await screen.findByText('This answer was cut off. Ask it to continue.')).toBeInTheDocument()
    expect(screen.queryByText(NO_REPLY)).not.toBeInTheDocument()
  })

  it('does not show the empty-reply message after a normal reply', async () => {
    const live = liveStream()
    stubApi({ ...base(), 'POST /api/chat-sessions/s1/messages': () => live.response })
    renderSheet()
    await send('hello')
    live.push('text', { delta: 'Hi!' })
    live.push('done', { message_id: 'a1', limit_reached: false, cut_off: false })
    live.close()
    expect((await screen.findAllByText('Hi!')).length).toBeGreaterThan(0)
    expect(screen.queryByText('The assistant sent no reply. Try again or rephrase.')).not.toBeInTheDocument()
    expect(screen.queryByText('This answer was cut off. Ask it to continue.')).not.toBeInTheDocument()
  })

  it('tells the user a streamed reply was cut off', async () => {
    const live = liveStream()
    stubApi({ ...base(), 'POST /api/chat-sessions/s1/messages': () => live.response })
    renderSheet()
    await send('long one')
    live.push('text', { delta: 'A long answer that stops mid' })
    live.push('done', { message_id: 'a1', limit_reached: false, cut_off: true })
    live.close()
    expect(await screen.findByText('This answer was cut off. Ask it to continue.')).toBeInTheDocument()
  })

  it('shows the cut-off notice on a stored reply after a reload', async () => {
    stubApi(
      base([
        msg({ id: 'u', role: 'user', content: [{ type: 'text', text: 'long one' }] }),
        msg({ id: 'a', content: [{ type: 'text', text: 'Cut here' }, { type: 'cut_off' }] }),
      ]),
    )
    renderSheet()
    expect(await screen.findByText('Cut here')).toBeInTheDocument()
    expect(screen.getByText('This answer was cut off. Ask it to continue.')).toBeInTheDocument()
  })

  it('shows the empty-reply message when the streamed reply is only whitespace', async () => {
    const live = liveStream()
    stubApi({ ...base(), 'POST /api/chat-sessions/s1/messages': () => live.response })
    renderSheet()
    await send('hello there')
    live.push('text', { delta: ' \n ' })
    live.push('done', { message_id: 'a1', limit_reached: false, cut_off: false })
    live.close()
    expect(await screen.findByRole('alert')).toHaveTextContent('The assistant sent no reply. Try again or rephrase.')
  })

  it('treats a stored whitespace-only reply as no reply after a reload', async () => {
    stubApi(
      base([
        msg({ id: 'u', role: 'user', content: [{ type: 'text', text: 'hello there' }] }),
        msg({ id: 'a', content: [{ type: 'text', text: '  \n ' }] }),
      ]),
    )
    renderSheet()
    // the question is the last visible item, so it is given back like any interrupted turn
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('hello there'))
  })
})
