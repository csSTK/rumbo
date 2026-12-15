import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import type { Day } from '../trips/api'
import type { CalendarItem, CalendarLink } from './api'
import { CalendarDayNotes } from './CalendarDayNotes'

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('../../shared/api/apiFetch', async (orig) => ({
  ...(await orig<typeof import('../../shared/api/apiFetch')>()),
  apiFetch,
}))
const online = vi.hoisted(() => ({ value: true }))
vi.mock('../../shared/offline/useOnlineStatus', () => ({ useOnlineStatus: () => online.value }))
const syncNow = vi.hoisted(() => vi.fn(async () => 'ok'))
vi.mock('../../shared/offline/instance', () => ({ syncEngine: { syncNow } }))

const TRIP = '11111111-1111-4111-8111-111111111111'
const DAY = { id: 'day-1', stops: [{ id: 'stop-1', place: { name: 'Livraria Lello' } }, { id: 'stop-2', place: { name: 'Museu do Fado' } }] } as unknown as Day
const LINK: CalendarLink = { enabled: true, calendar_id: 'c', calendar_name: 'Trips', status: 'active', last_pushed_at: null, last_pulled_at: null }
const item = (over: Partial<CalendarItem>): CalendarItem => ({
  id: 'i1', subject_kind: 'stop', state: 'pending_removal', note_code: null, note_at: null,
  day_id: null, stop_id: 'stop-1', booking_id: null, ...over,
})

let items: CalendarItem[]
let link: CalendarLink
const posts: string[] = []

beforeEach(() => {
  online.value = true
  link = LINK
  items = []
  posts.length = 0
  syncNow.mockClear()
  apiFetch.mockReset()
  apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${path}`
    if (key === `GET /trips/${TRIP}/calendar-link`) return link
    if (key === `GET /trips/${TRIP}/calendar-link/items`) return items
    if (init?.method === 'POST') {
      posts.push(key)
      return undefined
    }
    throw new Error(`unexpected ${key}`)
  })
})

async function renderNotes(canEdit = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await renderWithI18n(
    <QueryClientProvider client={client}>
      <CalendarDayNotes tripId={TRIP} day={DAY} canEdit={canEdit} />
    </QueryClientProvider>,
  )
}

describe('CalendarDayNotes', () => {
  it('shows a pending removal of a stop of the open day only', async () => {
    items = [item({}), item({ id: 'i2', stop_id: 'stop-other' })]
    await renderNotes()
    expect(await screen.findByText('Removed in your calendar: Livraria Lello')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Keep' })).toHaveLength(1)
  })

  it('asks before Delete stop, then confirms and syncs the trip', async () => {
    items = [item({})]
    await renderNotes()
    await userEvent.click(await screen.findByRole('button', { name: 'Delete stop' }))
    expect(posts).toEqual([])
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete stop' }))
    await waitFor(() => expect(posts).toEqual([`POST /trips/${TRIP}/calendar-link/items/i1/confirm`]))
    await waitFor(() => expect(syncNow).toHaveBeenCalled())
    await waitFor(() => expect(screen.queryByText(/Removed in your calendar/)).not.toBeInTheDocument())
  })

  it('Keep posts keep and removes the row', async () => {
    items = [item({})]
    await renderNotes()
    await userEvent.click(await screen.findByRole('button', { name: 'Keep' }))
    await waitFor(() => expect(posts).toEqual([`POST /trips/${TRIP}/calendar-link/items/i1/keep`]))
    await waitFor(() => expect(screen.queryByText(/Removed in your calendar/)).not.toBeInTheDocument())
  })

  it('viewers see no Delete stop', async () => {
    items = [item({})]
    await renderNotes(false)
    await screen.findByText('Removed in your calendar: Livraria Lello')
    expect(screen.queryByRole('button', { name: 'Delete stop' })).not.toBeInTheDocument()
  })

  it('shows a one-line note by code and dismiss removes it', async () => {
    items = [item({ id: 'n1', state: 'synced', subject_kind: 'booking', stop_id: null, day_id: 'day-1', note_code: 'readonly_reverted' })]
    await renderNotes()
    expect(await screen.findByText('Changes to this booking in your calendar were undone. Edit it in Rumbo.')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    await waitFor(() => expect(posts).toEqual([`POST /trips/${TRIP}/calendar-link/items/n1/dismiss-note`]))
    await waitFor(() => expect(screen.queryByText(/were undone/)).not.toBeInTheDocument())
  })

  it('names the row each button acts on and labels the region', async () => {
    items = [
      item({}),
      item({ id: 'i2', stop_id: 'stop-2' }),
      item({ id: 'n1', state: 'synced', subject_kind: 'day', stop_id: null, day_id: 'day-1', note_code: 'viewer_reverted' }),
    ]
    await renderNotes()
    await screen.findByRole('region', { name: 'Calendar changes' })
    const keeps = screen.getAllByRole('button', { name: 'Keep' })
    expect(keeps).toHaveLength(2)
    expect(keeps[0]).toHaveAccessibleDescription('Removed in your calendar: Livraria Lello')
    expect(keeps[1]).toHaveAccessibleDescription('Removed in your calendar: Museu do Fado')
    expect(screen.getByRole('button', { name: 'Dismiss' })).toHaveAccessibleDescription(/only view this trip/)
  })

  it('shows a failed action as an error note', async () => {
    items = [item({})]
    await renderNotes()
    apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (init?.method === 'POST') throw new Error('boom')
      return path.endsWith('/items') ? items : link
    })
    await userEvent.click(await screen.findByRole('button', { name: 'Keep' }))
    expect(await screen.findByRole('alert')).toHaveClass('calendar-notes__text--error')
  })

  it('renders nothing offline', async () => {
    online.value = false
    items = [item({})]
    await renderNotes()
    expect(screen.queryByText(/Removed in your calendar/)).not.toBeInTheDocument()
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it('renders nothing without a calendar link', async () => {
    link = { ...LINK, enabled: false }
    items = [item({})]
    await renderNotes()
    await waitFor(() => expect(apiFetch).toHaveBeenCalled())
    expect(screen.queryByText(/Removed in your calendar/)).not.toBeInTheDocument()
    expect(apiFetch).not.toHaveBeenCalledWith(`/trips/${TRIP}/calendar-link/items`)
  })
})
