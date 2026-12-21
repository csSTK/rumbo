import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { seedItinerary } from '../trips/testSeed'
import { MessageList } from './MessageList'

const place = (id: string, name: string) => ({ id, name, longitude: 1, latitude: 2, country_code: 'PT' })
const stop = (id: string, pid: string, name: string, position: number) => ({
  id,
  position,
  place_id: pid,
  place: place(pid, name),
  kind: 'visit',
  planned_arrival: null,
  planned_departure: null,
  duration_minutes: null,
  notes: null,
  source: 'manual',
  version: 1,
})
const day = (id: string, position: number, stops: ReturnType<typeof stop>[]) => ({
  id,
  trip_id: 't1',
  position,
  title: null,
  notes: null,
  overnight_stop_id: null,
  version: 1,
  stops,
})

const base = { tool: null, canConfirm: true, busyId: null, onConfirm: () => {}, onReject: () => {} }

describe('MessageList', () => {
  it('opens the day when a day reference is clicked', async () => {
    await seedItinerary({ id: 't1', title: 'T' }, 'owner', [day('d1', 0, []), day('d2', 1, [stop('s1', 'p1', 'Sintra', 0)])])
    const onOpenDay = vi.fn()
    render(<MessageList {...base} tripId="t1" onOpenDay={onOpenDay} items={[{ key: 'a', role: 'assistant', text: 'Go to **Day 2** soon' }]} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Open Day 2' }))
    expect(onOpenDay).toHaveBeenCalledWith('d2', undefined)
  })

  it('opens the day and selects the stop for a stop name', async () => {
    await seedItinerary({ id: 't1', title: 'T' }, 'owner', [day('d1', 0, []), day('d2', 1, [stop('s1', 'p1', 'Sintra', 0)])])
    const onOpenDay = vi.fn()
    render(<MessageList {...base} tripId="t1" onOpenDay={onOpenDay} items={[{ key: 'a', role: 'assistant', text: 'Visit Sintra.' }]} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Show Sintra on its day' }))
    expect(onOpenDay).toHaveBeenCalledWith('d2', 's1')
  })

  it('leaves out-of-range days as text and shows no buttons without a handler', async () => {
    await seedItinerary({ id: 't1', title: 'T' }, 'owner', [day('d1', 0, [])])
    const { rerender } = render(<MessageList {...base} tripId="t1" onOpenDay={() => {}} items={[{ key: 'a', role: 'assistant', text: 'Day 5 and Day 1' }]} />)
    await waitFor(() => expect(screen.getAllByRole('button')).toHaveLength(1))
    rerender(<MessageList {...base} tripId="t1" items={[{ key: 'a', role: 'assistant', text: 'Day 1' }]} />)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('exposes the messages as a named list with the author of each message', () => {
    render(
      <MessageList
        {...base}
        items={[
          { key: 'u', role: 'user', text: 'Where to eat?' },
          { key: 'a', role: 'assistant', text: 'Try the harbour.' },
        ]}
      />,
    )
    const items = within(screen.getByRole('list', { name: 'Conversation' })).getAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(items[0]).toHaveTextContent('You')
    expect(items[0]).toHaveTextContent('Where to eat?')
    expect(items[1]).toHaveTextContent('Assistant')
    expect(items[1]).toHaveTextContent('Try the harbour.')
  })

  it('shows no list while the conversation is empty', () => {
    render(<MessageList {...base} items={[]} />)
    expect(screen.queryByRole('list')).not.toBeInTheDocument()
  })

  it('adds no live region of its own to the messages', () => {
    render(<MessageList {...base} items={[{ key: 'a', role: 'assistant', text: 'Hello' }]} />)
    const list = screen.getByRole('list', { name: 'Conversation' })
    expect(list.querySelector('[aria-live], [role="log"], [role="status"], [role="alert"]')).toBeNull()
    expect(list).not.toHaveAttribute('aria-live')
  })

  it('renders user text as plain text, not markdown', () => {
    render(<MessageList {...base} items={[{ key: 'u', role: 'user', text: '**x**' }]} />)
    expect(screen.getByText('**x**')).toBeTruthy()
  })

  it('shows place cards only under the message that has places', async () => {
    await seedItinerary({ id: 't1', title: 'T' }, 'owner', [day('d1', 0, [])])
    const places = [{ place_id: 'p1', name: 'Cafe Alfama', category: 'cafe', lat: 1, lon: 1, opening_hours: null }]
    render(
      <MessageList
        {...base}
        tripId="t1"
        items={[
          { key: 'a', role: 'assistant', text: 'Plain answer' },
          { key: 'b', role: 'assistant', text: 'Try the cafe', messageId: 'b', places },
        ]}
      />,
    )
    expect(await screen.findByText('Cafe Alfama')).toBeInTheDocument()
    expect(screen.getAllByRole('list')).toHaveLength(2)
  })
})
