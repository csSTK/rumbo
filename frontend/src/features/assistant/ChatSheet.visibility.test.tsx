import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatSheet } from './ChatSheet'
import { stubApi } from './testUtil'

// The same cases are pinned for the server in backend/tests/assistant/test_dangling_question.py:
// the server reuses a question exactly when nothing below is visible here.

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const TRIP = 'trip-1'
const session = { id: 's1', trip_id: TRIP, title: null, created_at: 'x', last_message_at: '2026-11-09T10:00:00Z' }
const Q = 'where to eat?'
const text = (t: string) => [{ type: 'text', text: t }]
const use = [{ type: 'tool_use', id: 't1', name: 'search_places', input: {} }]
const result = [{ type: 'tool_result', tool_use_id: 't1', content: '<tool_data>{}</tool_data>' }]
const msg = (id: string, role: string, content: unknown[], over: Record<string, unknown> = {}) => ({
  id,
  role,
  content,
  proposal: null,
  proposal_status: null,
  created_at: 'x',
  ...over,
})
const opaque = [{ type: 'opaque', provider: 'anthropic', data: {} }]
const cafe = { place_id: 'p1', name: 'Cafe Alfama', category: 'cafe', lat: 2.1, lon: 1, opening_hours: null }
const travel = [
  {
    query: { kind: 'flight', from: { name: 'Lisbon', lat: 1, lon: 2 }, to: { name: 'Porto', lat: 3, lon: 4 }, place: null, depart_date: '2027-05-01', return_date: null, check_in: null, check_out: null, travellers: null },
    mode: 'web',
    reason: null,
    error: null,
    results: [{ kind: 'flight', title: 'TAP TP1932', provider: 'TAP', depart_at: '2027-05-01T09:30', arrive_at: null, check_in: null, check_out: null, price: 89, currency: 'EUR', price_is_estimate: true, url: 'https://www.flytap.com/x' }],
  },
]

function renderWith(after: unknown[]) {
  stubApi({
    [`GET /api/trips/${TRIP}/chat-sessions`]: () => Response.json([session]),
    'GET /api/chat-sessions/s1/messages': () => Response.json([msg('u', 'user', text(Q)), ...after]),
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ChatSheet tripId={TRIP} canConfirm onClose={() => {}} />
    </QueryClientProvider>,
  )
}

/** A reused question comes back into the input box (nothing visible follows it). */
const reused = () => waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue(Q))

describe('ChatSheet which stored messages are visible', () => {
  it.each([
    ['a tool-only assistant row and its result', [msg('a', 'assistant', use), msg('r', 'tool', result)]],
    ['a whitespace-only assistant row', [msg('a', 'assistant', text(' \n ')), msg('r', 'tool', result)]],
    [
      'a tool-free assistant row without text (only an opaque block) with places',
      [msg('a', 'assistant', opaque, { places: [cafe] })],
    ],
    [
      'a tool-free assistant row without text (only an opaque block) with travel results',
      [msg('a', 'assistant', opaque, { travel_results: travel })],
    ],
  ])('hides %s, so the question is given back', async (_name, after) => {
    renderWith(after)
    await reused()
    expect(screen.queryByText('Cafe Alfama')).not.toBeInTheDocument()
    expect(screen.queryByText('TAP TP1932')).not.toBeInTheDocument()
  })

  it('shows a proposal row without text, so the question is not given back', async () => {
    renderWith([
      msg('a', 'assistant', use, {
        proposal: { summary: 'Add Cafe X', ops: [], display: [] },
        proposal_status: 'pending',
      }),
      msg('r', 'tool', result),
    ])
    expect(await screen.findByText('Add Cafe X')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('')
  })

  it('shows an assistant row with text, so the question is not given back', async () => {
    renderWith([msg('a', 'assistant', text('Try Cafe X'))])
    expect(await screen.findByText('Try Cafe X')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('')
  })
})
