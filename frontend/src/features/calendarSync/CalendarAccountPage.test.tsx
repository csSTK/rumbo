import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../shared/api/apiFetch'
import { renderWithI18n } from '../../test/renderWithI18n'
import type { CalendarAccount } from './api'
import { CalendarAccountPage } from './CalendarAccountPage'

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('../../shared/api/apiFetch', async (orig) => ({
  ...(await orig<typeof import('../../shared/api/apiFetch')>()),
  apiFetch,
}))

const NONE: CalendarAccount = { provider: null, hint: null, status: null, providers_available: ['google', 'caldav'] }
const CALDAV: CalendarAccount = { ...NONE, provider: 'caldav', hint: 'ada@icloud.com', status: 'active' }

/** The server's answers; `account` is what GET returns and changes with connect/disconnect. */
function serve(initial: CalendarAccount, overrides: Record<string, (init?: RequestInit) => unknown> = {}) {
  let account = initial
  apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${path}`
    if (overrides[key]) return overrides[key](init)
    if (key === 'GET /me/calendar-account') return account
    if (key === 'POST /me/calendar-account/caldav') return (account = CALDAV)
    if (key === 'DELETE /me/calendar-account') {
      account = NONE
      return undefined
    }
    throw new Error(`unexpected ${key}`)
  })
}

async function renderPage(entry = '/settings/calendar', language: 'en' | 'de' = 'en') {
  const root = createRootRoute()
  const page = createRoute({
    getParentRoute: () => root,
    path: '/settings/calendar',
    validateSearch: (s: Record<string, unknown>) => ({ ...(typeof s.result === 'string' ? { result: s.result } : {}) }),
    component: CalendarAccountPage,
  })
  const settings = createRoute({ getParentRoute: () => root, path: '/settings', component: () => null })
  const router = createRouter({
    routeTree: root.addChildren([page, settings]),
    history: createMemoryHistory({ initialEntries: [entry] }),
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await renderWithI18n(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
    { language },
  )
  return router
}

beforeEach(() => {
  apiFetch.mockReset()
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('CalendarAccountPage', () => {
  it('has a back link to Settings at the top', async () => {
    serve(NONE)
    await renderPage()
    expect(await screen.findByRole('link', { name: 'Back' })).toHaveAttribute('href', '/settings')
  })

  it('connects CalDAV with url, username and password, then shows the hint and clears the password', async () => {
    serve(NONE)
    await renderPage()
    await userEvent.type(await screen.findByLabelText('Server URL'), 'https://caldav.icloud.com')
    await userEvent.type(screen.getByLabelText('Username'), 'ada@icloud.com')
    await userEvent.type(screen.getByLabelText('App password'), 's3cret-app-pw')
    await userEvent.click(screen.getByRole('button', { name: 'Connect CalDAV' }))
    expect(await screen.findByText('ada@icloud.com')).toBeInTheDocument()
    const post = apiFetch.mock.calls.find(([, init]) => init?.method === 'POST')
    expect(post?.[0]).toBe('/me/calendar-account/caldav')
    expect(JSON.parse(post?.[1].body)).toEqual({
      url: 'https://caldav.icloud.com',
      username: 'ada@icloud.com',
      password: 's3cret-app-pw',
    })
    expect(screen.queryByText('s3cret-app-pw')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('App password')).not.toBeInTheDocument()
  })

  // The code is deliberately one without a catalog entry: the page then shows the server's own message.
  it('falls back to the server message for an untranslated error code, keeps the form and clears the password', async () => {
    serve(NONE, {
      'POST /me/calendar-account/caldav': () => {
        throw new ApiError(400, { code: 'untranslated_future_code', message: 'The server rejected these credentials.' })
      },
    })
    await renderPage()
    await userEvent.type(await screen.findByLabelText('Server URL'), 'https://caldav.icloud.com')
    await userEvent.type(screen.getByLabelText('Username'), 'ada')
    await userEvent.type(screen.getByLabelText('App password'), 'wrong')
    await userEvent.click(screen.getByRole('button', { name: 'Connect CalDAV' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The server rejected these credentials.')
    expect(screen.getByLabelText('Server URL')).toHaveValue('https://caldav.icloud.com')
    expect(screen.getByLabelText('Username')).toHaveValue('ada')
    expect(screen.getByLabelText('App password')).toHaveValue('')
  })

  it('hides the Google button when the provider is not available', async () => {
    serve({ ...NONE, providers_available: ['caldav'] })
    await renderPage()
    await screen.findByLabelText('Server URL')
    expect(screen.queryByRole('button', { name: 'Connect Google' })).not.toBeInTheDocument()
  })

  it('sends the browser to the authorization URL when Google is connected', async () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { ...window.location, assign })
    serve(NONE, {
      'POST /me/calendar-account/google/start': () => ({ authorization_url: 'https://accounts.example/consent?x=1' }),
    })
    await renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Connect Google' }))
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://accounts.example/consent?x=1'))
  })

  it('asks for confirmation before disconnecting and then calls DELETE', async () => {
    serve(CALDAV)
    await renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Disconnect' }))
    const dialog = screen.getByRole('alertdialog')
    expect(dialog).toHaveTextContent(/removes the events it created/i)
    expect(apiFetch.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false)
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(apiFetch.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false)
    await userEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Disconnect and remove events' }))
    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/me/calendar-account', { method: 'DELETE' }))
    expect(await screen.findByLabelText('Server URL')).toBeInTheDocument()
  })

  it('moves focus to the card heading, not the disabled Disconnect button, after confirming a disconnect', async () => {
    let deleted = false
    serve(CALDAV, {
      'DELETE /me/calendar-account': () => {
        deleted = true
        return undefined
      },
      'GET /me/calendar-account': () => (deleted ? { ...CALDAV, status: 'disconnecting' } : CALDAV),
    })
    await renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Disconnect' }))
    await userEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Disconnect and remove events' }),
    )
    expect(await screen.findByText('Disconnecting')).toBeInTheDocument()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(document.activeElement).not.toBe(screen.getByRole('button', { name: 'Disconnect' }))
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeDisabled()
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 2 }))
  })

  it('shows Disconnecting without a connect form after DELETE while trips are synced, then the forms once the account is gone', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      let gone = false
      let deleted = false
      serve(CALDAV, {
        'DELETE /me/calendar-account': () => {
          deleted = true
          return undefined
        },
        'GET /me/calendar-account': () => (!deleted ? CALDAV : gone ? NONE : { ...CALDAV, status: 'disconnecting' }),
      })
      await renderPage()
      await userEvent.click(await screen.findByRole('button', { name: 'Disconnect' }))
      await userEvent.click(
        within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Disconnect and remove events' }),
      )
      expect(await screen.findByText('Disconnecting')).toBeInTheDocument()
      expect(screen.queryByLabelText('Server URL')).not.toBeInTheDocument()
      gone = true
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
      })
      expect(await screen.findByLabelText('Server URL')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('offers Reconnect when the account needs to be reconnected', async () => {
    serve({ ...CALDAV, status: 'reconnect_needed' })
    await renderPage()
    expect(await screen.findByText('Needs to be reconnected')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Reconnect with a new app password' }))
    expect(screen.getByLabelText('Server URL')).toBeInTheDocument()
    // Reconnecting keeps the provider: switching to Google needs a disconnect first.
    expect(screen.queryByRole('button', { name: 'Connect Google' })).not.toBeInTheDocument()
  })

  it('offers Reconnect for a Google account that needs it and starts the consent again', async () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { ...window.location, assign })
    serve(
      { ...NONE, provider: 'google', hint: 'ada@gmail.com', status: 'reconnect_needed' },
      { 'POST /me/calendar-account/google/start': () => ({ authorization_url: 'https://accounts.example/c' }) },
    )
    await renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Reconnect' }))
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://accounts.example/c'))
  })

  it.each([
    ['calendar_auth_failed', 'Der Kalenderserver hat den Benutzernamen oder das App-Passwort abgelehnt.'],
    ['calendar_connect_failed', 'Diese Adresse antwortet nicht wie ein Kalenderserver. Prüfe die Server-URL.'],
  ])('shows the German text for the CalDAV connect failure %s under the de locale', async (code, text) => {
    serve(NONE, {
      'POST /me/calendar-account/caldav': () => {
        throw new ApiError(400, { code, message: 'English server message' })
      },
    })
    await renderPage('/settings/calendar', 'de')
    await userEvent.type(await screen.findByLabelText('Server-URL'), 'https://caldav.icloud.com')
    await userEvent.type(screen.getByLabelText('Benutzername'), 'ada')
    await userEvent.type(screen.getByLabelText('App-Passwort'), 'wrong')
    await userEvent.click(screen.getByRole('button', { name: 'CalDAV verbinden' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(text)
  })

  it('shows no Reconnect for a healthy account', async () => {
    serve(CALDAV)
    await renderPage()
    await screen.findByText('ada@icloud.com')
    expect(screen.queryByRole('button', { name: /Reconnect/ })).not.toBeInTheDocument()
  })

  it('shows a banner for the OAuth result and clears it from the URL', async () => {
    serve(CALDAV)
    const router = await renderPage('/settings/calendar?result=connected')
    expect(await screen.findByText('Your calendar is connected.')).toBeInTheDocument()
    await waitFor(() => expect(router.state.location.search).toEqual({}))
    expect(screen.getByText('Your calendar is connected.')).toBeInTheDocument()
  })

  it('explains a denied OAuth result', async () => {
    serve(NONE)
    await renderPage('/settings/calendar?result=denied')
    expect(await screen.findByText(/didn't allow access/)).toBeInTheDocument()
  })

  it.each([
    ['scope_missing', /Allow calendar access/],
    ['already_connected', /calendar is already connected/],
    ['failed', /didn't work/],
    ['something_new', /didn't work/],
  ])('shows a banner for the OAuth result %s', async (code, text) => {
    serve(NONE)
    const router = await renderPage(`/settings/calendar?result=${code}`)
    expect(await screen.findByRole('alert')).toHaveTextContent(text)
    await waitFor(() => expect(router.state.location.search).toEqual({}))
  })

  it('polls the account while it is disconnecting and shows the result', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      let calls = 0
      serve(CALDAV, {
        'GET /me/calendar-account': () => (++calls < 2 ? { ...CALDAV, status: 'disconnecting' } : NONE),
      })
      await renderPage()
      expect(await screen.findByText('Disconnecting')).toBeInTheDocument()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
      })
      expect(await screen.findByLabelText('Server URL')).toBeInTheDocument()
      expect(calls).toBeGreaterThanOrEqual(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('disables the actions and says so while offline', async () => {
    serve(NONE)
    await renderPage()
    await screen.findByLabelText('Server URL')
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    act(() => void window.dispatchEvent(new Event('offline')))
    expect(screen.getByRole('status')).toHaveTextContent(/offline/i)
    expect(screen.getByRole('button', { name: 'Connect Google' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Connect CalDAV' })).toBeDisabled()
  })

  it('disables Disconnect while offline', async () => {
    serve(CALDAV)
    await renderPage()
    await screen.findByText('ada@icloud.com')
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    act(() => void window.dispatchEvent(new Event('offline')))
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeDisabled()
  })
})
