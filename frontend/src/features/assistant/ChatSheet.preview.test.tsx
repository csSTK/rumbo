import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { syncEngine } from '../../shared/offline/instance'
import { ChatSheet } from './ChatSheet'
import { getSnapshot, setPreview } from './mapChannel'
import { stubApi } from './testUtil'

const TRIP = 'trip-1'
const session = { id: 's1', trip_id: TRIP, title: null, created_at: 'x', last_message_at: '2026-11-09T10:00:00Z' }
const json = (b: unknown, status = 200) => Response.json(b, { status })
const proposal = { summary: 'Add Sintra', ops: [{ op: 'add_stop', label: 'Add Sintra' }, { op: 'remove_stop', label: 'Remove Cascais' }] }
const message = {
  id: 'a1',
  role: 'assistant',
  content: [{ type: 'text', text: 'hi' }],
  proposal,
  proposal_status: 'pending',
  created_at: 'x',
}
const previewOut = {
  mode: 'drive',
  op_indexes: [0, 1],
  unsimulated_op_indexes: [],
  days: [],
  added_stops: [{ op_index: 0, stop_id: null, day_id: 'd1', name: 'Sintra', lat: 38.8, lon: -9.4 }],
  removed_stops: [],
  moved_stops: [],
}

beforeEach(() => {
  vi.spyOn(syncEngine, 'syncNow').mockResolvedValue(undefined as never)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  setPreview(null)
})

function setup(extra: Record<string, () => Response> = {}) {
  const calls = stubApi({
    [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
    'GET /api/chat-sessions/s1/messages': () => json([message]),
    'GET /api/chat-messages/a1/preview?ops=0%2C1': () => json(previewOut),
    ...extra,
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(
    <QueryClientProvider client={client}>
      <ChatSheet tripId={TRIP} canConfirm onClose={() => {}} />
    </QueryClientProvider>,
  )
  return { calls, ...view }
}

describe('ChatSheet proposal preview', () => {
  it('sets the map preview while the card is visible', async () => {
    setup()
    await screen.findByRole('group', { name: 'Proposed changes' })
    await waitFor(() => expect(getSnapshot().preview?.added).toEqual([{ lat: 38.8, lon: -9.4, name: 'Sintra' }]))
  })

  it('clears the preview when the sheet closes', async () => {
    const { unmount } = setup()
    await waitFor(() => expect(getSnapshot().preview).not.toBeNull())
    unmount()
    expect(getSnapshot().preview).toBeNull()
  })

  it('clears the preview when the proposal is confirmed and sends only the ticked ops', async () => {
    const { calls } = setup({
      'GET /api/chat-messages/a1/preview?ops=0': () => json({ ...previewOut, op_indexes: [0] }),
      'POST /api/chat-messages/a1/confirm': () => json({ message: { ...message, proposal_status: 'confirmed' }, applied: 1 }),
    })
    const card = await screen.findByRole('group', { name: 'Proposed changes' })
    await waitFor(() => expect(getSnapshot().preview).not.toBeNull())
    await userEvent.click(within(card).getByRole('checkbox', { name: 'Remove Cascais' }))
    await userEvent.click(within(card).getByRole('button', { name: 'Confirm' }))
    expect(await within(card).findByText('Applied')).toBeInTheDocument()
    expect(getSnapshot().preview).toBeNull()
    const post = calls.find((c) => c.key === 'POST /api/chat-messages/a1/confirm')!
    expect(JSON.parse(post.init!.body as string)).toEqual({ op_indexes: [0] })
  })

  it('clears the preview when the proposal is rejected', async () => {
    setup({ 'POST /api/chat-messages/a1/reject': () => json({ ...message, proposal_status: 'rejected' }) })
    const card = await screen.findByRole('group', { name: 'Proposed changes' })
    await waitFor(() => expect(getSnapshot().preview).not.toBeNull())
    await userEvent.click(within(card).getByRole('button', { name: 'Reject' }))
    expect(await within(card).findByText('Rejected')).toBeInTheDocument()
    expect(getSnapshot().preview).toBeNull()
  })
})
