import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../shared/api/apiFetch'
import { renderWithI18n } from '../../test/renderWithI18n'
import type { CalendarAccount, CalendarInfo, CalendarLink } from './api'
import { TripCalendarSheet } from './TripCalendarSheet'

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('../../shared/api/apiFetch', async (orig) => ({
  ...(await orig<typeof import('../../shared/api/apiFetch')>()),
  apiFetch,
}))
const online = vi.hoisted(() => ({ value: true }))
vi.mock('../../shared/offline/useOnlineStatus', () => ({ useOnlineStatus: () => online.value }))
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}))

const TRIP = '11111111-1111-4111-8111-111111111111'
const NONE: CalendarAccount = { provider: null, hint: null, status: null, providers_available: ['google', 'caldav'] }
const GOOGLE: CalendarAccount = { ...NONE, provider: 'google', hint: 'ada@gmail.com', status: 'active' }
const CALENDARS: CalendarInfo[] = [
  { id: 'cal-home', name: 'Home', primary: true, writable: true, timezone: null },
  { id: 'cal-trips', name: 'Trips', primary: false, writable: true, timezone: null },
  { id: 'cal-holidays', name: 'Holidays', primary: false, writable: false, timezone: null },
]
const OFF: CalendarLink = { enabled: false, calendar_id: null, calendar_name: null, status: null, last_pushed_at: null, last_pulled_at: null, error: null }
const ON: CalendarLink = { ...OFF, enabled: true, calendar_id: 'cal-trips', calendar_name: 'Trips', status: 'active', last_pushed_at: '2027-05-01T10:30:00Z' }

function serve(account: CalendarAccount, link: CalendarLink) {
  let current = link
  apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${path}`
    if (key === 'GET /me/calendar-account') return account
    if (key === 'GET /me/calendar-account/calendars') return CALENDARS
    if (key === `GET /trips/${TRIP}/calendar-link`) return current
    if (key === `PUT /trips/${TRIP}/calendar-link`) {
      const id = JSON.parse(String(init?.body)).calendar_id as string
      return (current = { ...ON, calendar_id: id, calendar_name: id })
    }
    if (key === `DELETE /trips/${TRIP}/calendar-link`) {
      current = { ...ON, status: 'removing' }
      return undefined
    }
    throw new Error(`unexpected ${key}`)
  })
}

async function renderSheet(viewer = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await renderWithI18n(
    <QueryClientProvider client={client}>
      <TripCalendarSheet tripId={TRIP} viewer={viewer} onClose={() => {}} />
    </QueryClientProvider>,
  )
}

const calls = (method: string) => apiFetch.mock.calls.filter(([, init]) => (init?.method ?? 'GET') === method)

beforeEach(() => {
  online.value = true
  apiFetch.mockReset()
})
afterEach(() => vi.restoreAllMocks())

describe('TripCalendarSheet', () => {
  it('links to Settings when no calendar is connected', async () => {
    serve(NONE, OFF)
    await renderSheet()
    const link = await screen.findByRole('link', { name: 'Connect a calendar in Settings' })
    expect(link).toHaveAttribute('href', '/settings/calendar')
    expect(screen.queryByRole('switch')).toBeNull()
  })

  it('picks a calendar and switching on sends PUT with that calendar_id', async () => {
    serve(GOOGLE, OFF)
    await renderSheet()
    await screen.findByRole('option', { name: 'Trips' })
    await userEvent.selectOptions(screen.getByLabelText('Calendar'), 'cal-trips')
    await userEvent.click(screen.getByRole('switch', { name: 'Sync this trip' }))
    await waitFor(() => expect(calls('PUT')).toHaveLength(1))
    expect(calls('PUT')[0]).toEqual([`/trips/${TRIP}/calendar-link`, { method: 'PUT', body: JSON.stringify({ calendar_id: 'cal-trips' }) }])
    expect(await screen.findByRole('switch', { name: 'Sync this trip' })).toBeChecked()
  })

  it('polls a removing link and enables the switch once it is gone', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      serve(GOOGLE, { ...ON, status: 'removing' })
      await renderSheet()
      expect(await screen.findByText(/Removing Rumbo's events/)).toBeInTheDocument()
      expect(screen.getByRole('switch', { name: 'Sync this trip' })).toBeDisabled()
      serve(GOOGLE, OFF)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
      })
      await waitFor(() => expect(screen.getByRole('switch', { name: 'Sync this trip' })).toBeEnabled())
    } finally {
      vi.useRealTimers()
    }
  })

  it('only offers writable calendars', async () => {
    serve(GOOGLE, OFF)
    await renderSheet()
    await screen.findByRole('option', { name: 'Trips' })
    expect(screen.queryByRole('option', { name: 'Holidays' })).toBeNull()
  })

  it('switching off sends DELETE and shows that events are being removed', async () => {
    serve(GOOGLE, ON)
    await renderSheet()
    const toggle = await screen.findByRole('switch', { name: 'Sync this trip' })
    await waitFor(() => expect(toggle).toBeChecked())
    expect(screen.getByLabelText('Calendar')).toBeDisabled()
    await userEvent.click(toggle)
    await waitFor(() => expect(calls('DELETE')).toHaveLength(1))
    expect(await screen.findByText(/Removing Rumbo's events from your calendar/)).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Sync this trip' })).toBeDisabled()
  })

  it('shows a loading status while the link loads', async () => {
    apiFetch.mockImplementation(async (path: string) => {
      if (path === '/me/calendar-account') return GOOGLE
      if (path === '/me/calendar-account/calendars') return CALENDARS
      return new Promise(() => {})
    })
    await renderSheet()
    expect(await screen.findByRole('status')).toHaveTextContent('Loading your calendar settings.')
  })

  it('shows an alert when the link cannot be loaded', async () => {
    apiFetch.mockImplementation(async (path: string) => {
      if (path === '/me/calendar-account') return GOOGLE
      if (path === '/me/calendar-account/calendars') return CALENDARS
      throw new Error('boom')
    })
    await renderSheet()
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load your calendar connection.')
  })

  it('shows the last sync time', async () => {
    serve(GOOGLE, ON)
    await renderSheet()
    expect(await screen.findByText(/Last synced/)).toBeInTheDocument()
  })

  it('shows the viewer note only for viewers', async () => {
    serve(GOOGLE, OFF)
    await renderSheet(true)
    expect(await screen.findByText(/changes in your calendar are not saved to the trip/i)).toBeInTheDocument()
  })

  it('shows no viewer note for editors', async () => {
    serve(GOOGLE, OFF)
    await renderSheet(false)
    await screen.findByRole('switch')
    expect(screen.queryByText(/not saved to the trip/i)).toBeNull()
  })

  it('disables the switch and says why while offline', async () => {
    online.value = false
    serve(GOOGLE, OFF)
    await renderSheet()
    expect(await screen.findByText(/You're offline/)).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Sync this trip' })).toBeDisabled()
  })

  it('shows the stored error with a way out and turns sync off from it', async () => {
    serve(GOOGLE, { ...ON, error: 'calendar_gone' })
    await renderSheet()
    expect(await screen.findByRole('alert')).toHaveTextContent('The calendar you chose is no longer available.')
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Turn sync off' }))
    await waitFor(() => expect(calls('DELETE')).toHaveLength(1))
  })

  it('offers Try again for a provider error, which confirms the same calendar', async () => {
    serve(GOOGLE, { ...ON, error: 'provider_error' })
    await renderSheet()
    expect(await screen.findByText(/keeps refusing some changes/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(calls('PUT')).toHaveLength(1))
    expect(JSON.parse(String(calls('PUT')[0][1].body))).toEqual({ calendar_id: 'cal-trips' })
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull())
  })

  it('says the calendar is read-only, without Try again', async () => {
    serve(GOOGLE, { ...ON, error: 'calendar_read_only' })
    await renderSheet()
    expect(await screen.findByRole('alert')).toHaveTextContent('read-only for Rumbo')
    expect(screen.getByRole('alert')).toHaveTextContent('up to 24 hours')
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Turn sync off' })).toBeInTheDocument()
  })

  it('tells the member when another member already syncs this trip into the calendar', async () => {
    serve(GOOGLE, OFF)
    const base = apiFetch.getMockImplementation()!
    apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
      if (init?.method === 'PUT') throw new ApiError(409, { code: 'calendar_already_linked', message: 'taken' })
      return base(path, init)
    })
    await renderSheet()
    await screen.findByRole('option', { name: 'Trips' })
    await userEvent.click(screen.getByRole('switch', { name: 'Sync this trip' }))
    expect(await screen.findByText(/already receives this trip from another member/)).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Sync this trip' })).not.toBeChecked()
  })

  it('shows no error block when the link is fine', async () => {
    serve(GOOGLE, ON)
    await renderSheet()
    await screen.findByRole('switch', { name: 'Sync this trip' })
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })
})
