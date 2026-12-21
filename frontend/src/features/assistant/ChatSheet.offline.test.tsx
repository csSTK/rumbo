import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { seedItinerary } from '../trips/testSeed'
import { AssistantLauncher } from './AssistantLauncher'
import { ChatSheet } from './ChatSheet'
import { getSnapshot, resetMapChannel, setPlaceMarkers } from './mapChannel'
import { stubApi } from './testUtil'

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
const cafe = { place_id: 'p1', name: 'Cafe Alfama', category: 'cafe', lat: 2.1, lon: 1, opening_hours: null }
const provider = { provider: 'anthropic', status: 'valid', hint: null, base_url: null, model: null }

const setOnline = (online: boolean) => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online)
  act(() => void window.dispatchEvent(new Event(online ? 'online' : 'offline')))
}

const seed = () =>
  seedItinerary({ id: TRIP, title: 'T' }, 'editor', [
    { id: 'd1', trip_id: TRIP, position: 0, title: null, notes: null, overnight_stop_id: null, version: 1, stops: [] },
  ])

const routes = (messages: unknown[]) => ({
  [`GET /api/trips/${TRIP}/chat-sessions`]: () => json([session]),
  'GET /api/chat-sessions/s1/messages': () => json(messages),
  'GET /api/ai-settings': () => json({ active_provider: 'anthropic', providers: [provider] }),
})

function renderLauncher(onOpenChange?: (open: boolean) => void) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <AssistantLauncher tripId={TRIP} role="owner" selectedDayId="d1" onOpenChange={onOpenChange} />
    </QueryClientProvider>,
  )
}

beforeEach(() => resetMapChannel())
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('assistant sheet when the connection drops', () => {
  it('stays open with the draft and disables sending with a hint', async () => {
    await seed()
    stubApi(routes([msg({ id: 'a1' })]))
    renderLauncher()
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    const box = await screen.findByRole('textbox', { name: 'Message' })
    await waitFor(() => expect(box).toBeEnabled())
    await userEvent.type(box, 'draft text')
    setOnline(false)
    expect(screen.getByRole('region', { name: 'Assistant' })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('draft text')
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    expect(screen.getByText('You are offline. The assistant needs a connection.')).toBeInTheDocument()
    expect(screen.getByText('hi')).toBeInTheDocument() // history stays readable
  })

  it('disables the starters offline', async () => {
    await seed()
    stubApi(routes([]))
    renderLauncher()
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    const group = await screen.findByRole('group', { name: 'Suggestions' })
    setOnline(false)
    for (const b of within(group).getAllByRole('button')) expect(b).toBeDisabled()
  })

  it('keeps stored travel cards and search links readable offline', async () => {
    await seed()
    const tr = [
      {
        query: { kind: 'flight', from: { name: 'Lisbon', lat: 1, lon: 2 }, to: { name: 'Porto', lat: 3, lon: 4 }, place: null, depart_date: '2027-05-01', return_date: null, check_in: null, check_out: null, travellers: null },
        mode: 'web',
        reason: null,
        error: null,
        results: [{ kind: 'flight', title: 'TAP TP1932', provider: 'TAP', depart_at: '2027-05-01T09:30', arrive_at: null, check_in: null, check_out: null, price: 89, currency: 'EUR', price_is_estimate: true, url: 'https://www.flytap.com/x' }],
      },
    ]
    stubApi(routes([msg({ id: 'a1', travel_results: tr })]))
    renderLauncher()
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    await screen.findByText('TAP TP1932')
    setOnline(false)
    expect(screen.getByText('TAP TP1932')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /^Google Flights/ })).toBeInTheDocument()
  })

  it('disables Clear chat offline', async () => {
    await seed()
    stubApi(routes([msg({ id: 'a1' })]))
    renderLauncher()
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    await screen.findByText('hi')
    setOnline(false)
    expect(screen.getByRole('button', { name: 'Clear chat' })).toBeDisabled()
  })

  it('saves a place to the wishlist offline from the open sheet and disables Add', async () => {
    await seed()
    stubApi(routes([msg({ id: 'a1', places: [cafe] })]))
    renderLauncher()
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    await screen.findByText('Cafe Alfama')
    await screen.findByRole('button', { name: 'Add to day 1: Cafe Alfama' })
    setOnline(false)
    expect(screen.getByRole('button', { name: 'Add to day 1: Cafe Alfama' })).toBeDisabled()
    expect(screen.getByText('Adding places needs a connection.')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Save Cafe Alfama to wishlist' }))
    expect(await screen.findByText('On the wishlist')).toBeInTheDocument()
    const items = await db.outbox.toArray()
    expect(items.length).toBeGreaterThan(0)
  })

  it('closes offline, hides the launcher button and reports the close', async () => {
    await seed()
    stubApi(routes([]))
    const onOpenChange = vi.fn()
    renderLauncher(onOpenChange)
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    await screen.findByRole('region', { name: 'Assistant' })
    setOnline(false)
    await userEvent.click(screen.getByRole('button', { name: 'Back to trip' }))
    expect(screen.queryByRole('region', { name: 'Assistant' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Ask the assistant' })).not.toBeInTheDocument()
    expect(onOpenChange).toHaveBeenLastCalledWith(false)
  })

  it('does not send when offline even on Enter', async () => {
    await seed()
    const calls = stubApi(routes([msg({ id: 'a1' })]))
    renderLauncher()
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    const box = await screen.findByRole('textbox', { name: 'Message' })
    await waitFor(() => expect(box).toBeEnabled())
    await userEvent.type(box, 'hello')
    setOnline(false)
    await userEvent.type(box, '{Enter}')
    expect(calls.some((c) => c.key.startsWith('POST'))).toBe(false)
  })
})

describe('place markers on the map', () => {
  const props = { tripId: TRIP, canConfirm: true, view: { day_id: 'd1' } }
  const renderSheet = (onClose = () => {}) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return render(
      <QueryClientProvider client={client}>
        <ChatSheet {...props} onClose={onClose} />
      </QueryClientProvider>,
    )
  }
  const pendingMsg = msg({
    id: 'prop1',
    proposal: { summary: 'Add Cafe', ops: [{ op: 'add_stop', label: 'x' }] },
    proposal_status: 'pending',
  })

  it('clears the markers when the sheet unmounts', async () => {
    await seed()
    stubApi(routes([msg({ id: 'a1', places: [cafe] })]))
    const view = renderSheet()
    await userEvent.click(await screen.findByRole('button', { name: 'Show Cafe Alfama on the map' }))
    expect(getSnapshot().places).toHaveLength(1)
    view.unmount()
    expect(getSnapshot().places).toBeNull()
  })

  it('clears the markers on Clear chat', async () => {
    await seed()
    stubApi({ ...routes([msg({ id: 'a1', places: [cafe] })]), 'DELETE /api/chat-sessions/s1': () => new Response(null, { status: 204 }) })
    renderSheet()
    await userEvent.click(await screen.findByRole('button', { name: 'Show Cafe Alfama on the map' }))
    await userEvent.click(screen.getByRole('button', { name: 'Clear chat' }))
    await userEvent.click(screen.getByRole('button', { name: 'Delete conversation' }))
    await waitFor(() => expect(screen.queryByText('Cafe Alfama')).not.toBeInTheDocument())
    expect(getSnapshot().places).toBeNull()
  })

  it.each([
    ['confirmed', 'Confirm', 'POST /api/chat-messages/prop1/confirm'],
    ['rejected', 'Reject', 'POST /api/chat-messages/prop1/reject'],
  ])('clears the markers when a proposal is %s', async (_n, button, key) => {
    await seed()
    stubApi({ ...routes([msg({ id: 'a1', places: [cafe] }), pendingMsg]), [key]: () => json({}) })
    renderSheet()
    await userEvent.click(await screen.findByRole('button', { name: 'Show Cafe Alfama on the map' }))
    expect(getSnapshot().places).not.toBeNull()
    await userEvent.click(screen.getByRole('button', { name: button }))
    await waitFor(() => expect(getSnapshot().places).toBeNull())
  })

  it('keeps unrelated markers untouched until one of those events', async () => {
    setPlaceMarkers([{ id: 'x', name: 'X', lat: 1, lon: 1 }])
    await seed()
    stubApi(routes([]))
    renderSheet()
    await screen.findByRole('textbox', { name: 'Message' })
    expect(getSnapshot().places).toHaveLength(1)
  })
})

describe('announcing returned proposals', () => {
  const pending = msg({
    id: 'prop1',
    content: [{ type: 'text', text: 'Proposed adding 1 place(s) to a day.' }],
    proposal: {
      summary: '',
      summary_code: 'add_places',
      summary_params: { count: 1 },
      ops: [{ op: 'add_stop', label: 'x' }],
      display: [{ code: 'add_stop', params: { name: 'Cafe Alfama', day: 1 } }],
    },
    proposal_status: 'pending',
  })

  it('announces the localized title of a coded proposal after Add to day', async () => {
    await seed()
    stubApi({ ...routes([msg({ id: 'a1', places: [cafe] })]), 'POST /api/chat-messages/a1/add-place': () => json(pending) })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <ChatSheet tripId={TRIP} canConfirm view={{ day_id: 'd1' }} onClose={() => {}} />
      </QueryClientProvider>,
    )
    await userEvent.click(await screen.findByRole('button', { name: 'Add to day 1: Cafe Alfama' }))
    await screen.findByRole('group', { name: 'Proposed changes' })
    const live = document.querySelector('.visually-hidden[role="status"]')!
    await waitFor(() => expect(live).toHaveTextContent('Add 1 place to a day'))
  })
})
