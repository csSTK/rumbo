import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { meQuery } from '../auth/api'
import { LanguageSync } from '../../shared/i18n/LanguageSync'
import { SettingsPage } from './SettingsPage'

const me = {
  id: 'u1',
  email: 'ada@example.com',
  display_name: 'Ada',
  home_currency: 'EUR',
  home_country: null as string | null,
  locale: 'en',
  locale_auto: false,
  theme: 'system',
}

afterEach(async () => {
  await db.meta.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.documentElement.removeAttribute('data-theme')
  localStorage.clear()
})

function stubApi(patch: (body: Record<string, unknown>) => Response = (b) => Response.json({ ...me, ...b })) {
  const fn = vi.fn((url: string, init?: RequestInit) => {
    if (url === '/api/me' && init?.method === 'PATCH') return Promise.resolve(patch(JSON.parse(init.body as string)))
    if (url === '/api/auth/me') return Promise.resolve(Response.json(me))
    return Promise.reject(new Error(`unexpected ${url}`))
  })
  vi.stubGlobal('fetch', fn)
  return fn
}

function patches(fn: ReturnType<typeof stubApi>) {
  return fn.mock.calls
    .filter(([, init]) => init?.method === 'PATCH')
    .map(([, init]) => JSON.parse(init!.body as string))
}

let client: QueryClient

// Stands in for another reader of the current user (route guard, budget home currency, sync runner).
function Probe() {
  const { data } = useQuery(meQuery)
  return <output aria-label="probe">{data?.home_currency}</output>
}

function renderPage() {
  const root = createRootRoute()
  const page = createRoute({ getParentRoute: () => root, path: '/', component: () => (
    <>
      <SettingsPage />
      <LanguageSync />
      <Probe />
    </>
  ) })
  const ai = createRoute({ getParentRoute: () => root, path: '/settings/ai', component: () => null })
  const templates = createRoute({ getParentRoute: () => root, path: '/templates', component: () => null })
  const router = createRouter({
    routeTree: root.addChildren([page, ai, templates]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
}

describe('SettingsPage', () => {
  it('shows the loaded profile', async () => {
    stubApi()
    renderPage()
    expect(await screen.findByLabelText('Name')).toHaveValue('Ada')
    expect(screen.getByLabelText('Home currency')).toHaveValue('EUR')
    expect(screen.getByLabelText('Language')).toHaveValue('en')
    expect(screen.getByRole('radio', { name: 'System' })).toBeChecked()
    expect(screen.getByRole('radio', { name: 'System' })).toBeChecked()
  })

  it('puts a back link to the trip list before the first card', async () => {
    stubApi()
    renderPage()
    await screen.findByLabelText('Name')
    const links = screen.getAllByRole('link')
    expect(links[0]).toHaveAccessibleName('Back')
    expect(links[0]).toHaveAttribute('href', '/')
    const profile = screen.getByRole('heading', { name: 'Profile' })
    expect(links[0].compareDocumentPosition(profile) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('switches the theme immediately and persists it', async () => {
    const fn = stubApi()
    renderPage()
    await userEvent.click(await screen.findByRole('radio', { name: 'Dark' }))
    expect(document.documentElement.dataset.theme).toBe('dark')
    await waitFor(() => expect(patches(fn)).toEqual([{ theme: 'dark' }]))
  })

  it('writes a saved change into the shared current-user cache', async () => {
    stubApi()
    renderPage()
    await userEvent.selectOptions(await screen.findByLabelText('Language'), 'de')
    await waitFor(() => expect(client.getQueryData<{ locale: string }>(meQuery.queryKey)?.locale).toBe('de'))
  })

  it('shows a saved change to every reader of the current user', async () => {
    stubApi()
    renderPage()
    const currency = await screen.findByLabelText('Home currency')
    expect(screen.getByLabelText('probe')).toHaveTextContent('EUR')
    await userEvent.clear(currency)
    await userEvent.type(currency, 'usd')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.getByLabelText('probe')).toHaveTextContent('USD'))
  })

  it('offers System, English, Deutsch, Español and Français', async () => {
    stubApi()
    renderPage()
    const select = await screen.findByLabelText('Language')
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual([
      'System',
      'English',
      'Deutsch',
      'Español',
      'Français',
    ])
  })

  it('switches to Français without reload and PATCHes only the locale', async () => {
    const fn = stubApi()
    renderPage()
    await userEvent.selectOptions(await screen.findByLabelText('Language'), 'Français')
    await waitFor(() => expect(patches(fn)).toEqual([{ locale: 'fr' }]))
    expect(await screen.findByRole('heading', { name: 'Réglages' })).toBeInTheDocument()
    expect(document.documentElement.lang).toBe('fr')
  })

  it('chooses System by PATCHing locale_auto with the resolved browser language', async () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['es-MX', 'en'])
    const fn = stubApi()
    renderPage()
    await userEvent.selectOptions(await screen.findByLabelText('Language'), 'System')
    await waitFor(() => expect(patches(fn)).toEqual([{ locale_auto: true, locale: 'es' }]))
  })

  it('shows System as selected for a locale_auto user', async () => {
    const fn = stubApi()
    fn.mockImplementation((url: string) =>
      Promise.resolve(url === '/api/auth/me' ? Response.json({ ...me, locale: 'es', locale_auto: true }) : Response.json({})),
    )
    renderPage()
    expect(await screen.findByLabelText('Language')).toHaveValue('system')
  })

  it('saves language on change', async () => {
    const fn = stubApi()
    renderPage()
    await userEvent.selectOptions(await screen.findByLabelText('Language'), 'de')
    await waitFor(() => expect(patches(fn)).toEqual([{ locale: 'de' }]))
  })

  it('saves name and currency with the Save button', async () => {
    const fn = stubApi()
    renderPage()
    const name = await screen.findByLabelText('Name')
    await userEvent.clear(name)
    await userEvent.type(name, 'Grace')
    const currency = screen.getByLabelText('Home currency')
    await userEvent.clear(currency)
    await userEvent.type(currency, 'usd')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(patches(fn)).toEqual([{ display_name: 'Grace', home_currency: 'USD' }]))
    expect(await screen.findByText('Saved')).toBeInTheDocument()
  })

  it('offers an optional home country in the UI language and saves the chosen code', async () => {
    const fn = stubApi()
    renderPage()
    const select = await screen.findByLabelText('Home country')
    expect(select).toHaveValue('')
    expect(screen.getByRole('option', { name: 'Not set' })).toBeInTheDocument()
    const names = screen.getAllByRole('option').map((o) => o.textContent ?? '')
    expect(names).toContain('Portugal')
    const countries = names.filter((n) => n !== 'Not set' && !['English', 'Deutsch'].includes(n))
    expect(countries.length).toBeGreaterThan(20)
    expect(screen.getByText(/only used for price comparisons.*private/i)).toBeInTheDocument()
    await userEvent.selectOptions(select, 'PT')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(patches(fn)).toEqual([{ display_name: 'Ada', home_currency: 'EUR', home_country: 'PT' }]))
  })

  it('clears the home country with null when Not set is chosen', async () => {
    const withCountry = { ...me, home_country: 'PT' }
    const fn = vi.fn((url: string, init?: RequestInit) => {
      if (url === '/api/me' && init?.method === 'PATCH') return Promise.resolve(Response.json({ ...withCountry, ...JSON.parse(init.body as string) }))
      if (url === '/api/auth/me') return Promise.resolve(Response.json(withCountry))
      return Promise.reject(new Error(`unexpected ${url}`))
    })
    vi.stubGlobal('fetch', fn)
    renderPage()
    const select = await screen.findByLabelText('Home country')
    expect(select).toHaveValue('PT')
    await userEvent.selectOptions(select, 'Not set')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(patches(fn)).toEqual([{ display_name: 'Ada', home_currency: 'EUR', home_country: null }]))
  })

  it('shows the cached home country offline and disables the select', async () => {
    const cached = { ...me, home_country: 'PT' }
    await db.setMeta('settings', { userId: 'u1', settings: cached })
    await db.setMeta('userId', 'u1')
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))))
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    renderPage()
    const select = await screen.findByLabelText('Home country')
    expect(select).toHaveValue('PT')
    expect(select).toBeDisabled()
    vi.restoreAllMocks()
  })

  it('shows an error when the server rejects a value', async () => {
    stubApi(() => Response.json({ code: 'validation_error', message: 'bad currency' }, { status: 422 }))
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not save/i)
  })

  it('reverts the theme when saving it fails', async () => {
    stubApi(() => Response.json({ code: 'x', message: 'x' }, { status: 500 }))
    renderPage()
    await userEvent.click(await screen.findByRole('radio', { name: 'Dark' }))
    await screen.findByRole('alert')
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false)
    expect(screen.getByRole('radio', { name: 'System' })).toBeChecked()
  })

  it('links to the AI settings page', async () => {
    stubApi()
    renderPage()
    expect(await screen.findByRole('link', { name: /AI settings/ })).toHaveAttribute('href', '/settings/ai')
  })

  it('links to the documents vault', async () => {
    stubApi()
    renderPage()
    expect(await screen.findByRole('link', { name: 'Documents' })).toHaveAttribute('href', '/documents')
  })

  it('links to My templates', async () => {
    stubApi()
    renderPage()
    expect(await screen.findByRole('link', { name: 'My templates' })).toHaveAttribute('href', '/templates')
  })

  it('links to Calendar sync', async () => {
    stubApi()
    renderPage()
    expect(await screen.findByRole('link', { name: 'Calendar sync' })).toHaveAttribute('href', '/settings/calendar')
  })

  it("links to Where I've been", async () => {
    stubApi()
    renderPage()
    expect(await screen.findByRole('link', { name: "Where I've been" })).toHaveAttribute('href', '/visited')
  })

  describe('offline', () => {
    function setOnline(value: boolean) {
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(value)
    }
    afterEach(() => vi.restoreAllMocks())

    it('shows the last loaded settings offline and disables saving with a hint', async () => {
      stubApi()
      renderPage()
      expect(await screen.findByLabelText('Name')).toHaveValue('Ada')
      await waitFor(async () => expect(await db.getMeta('settings')).toBeTruthy())
      await db.setMeta('userId', 'u1') // what SyncRunner persists for the signed-in user
      document.body.innerHTML = ''

      const fn = vi.fn((_url: string, _init?: RequestInit) => Promise.reject(new TypeError('Failed to fetch')))
      vi.stubGlobal('fetch', fn)
      setOnline(false)
      renderPage()
      expect(await screen.findByLabelText('Name')).toHaveValue('Ada')
      act(() => void window.dispatchEvent(new Event('offline')))
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
      expect(screen.getByLabelText('Language')).toBeDisabled()
      expect(screen.getByText(/offline.*back online/i)).toBeInTheDocument()
      expect(fn.mock.calls.filter(([, i]) => i?.method === 'PATCH')).toHaveLength(0)
    })

    it('does not show the cached copy when the server rejects the session', async () => {
      await db.setMeta('settings', { userId: 'u1', settings: me })
      vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ code: 'unauthorized', message: 'no' }, { status: 401 }))))
      renderPage()
      expect(await screen.findByText('Could not load your settings.')).toBeInTheDocument()
      expect(screen.queryByLabelText('Name')).not.toBeInTheDocument()
      expect(await db.getMeta('settings')).toBeUndefined()
    })

    it('does not show another user\'s cached copy offline', async () => {
      await db.setMeta('settings', { userId: 'userA', settings: me })
      vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))))
      await db.setMeta('userId', 'userB')
      setOnline(false)
      renderPage()
      expect(await screen.findByText('Could not load your settings.')).toBeInTheDocument()
      expect(screen.queryByDisplayValue('Ada')).not.toBeInTheDocument()
    })

    it('shows the cached copy after an offline reload using the persisted user id', async () => {
      await db.setMeta('userId', 'u1')
      await db.setMeta('settings', { userId: 'u1', settings: me })
      vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))))
      setOnline(false)
      renderPage()
      expect(await screen.findByLabelText('Name')).toHaveValue('Ada')
    })

    it('does not show a copy of another user than the persisted one', async () => {
      await db.setMeta('userId', 'u2')
      await db.setMeta('settings', { userId: 'u1', settings: me })
      vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))))
      setOnline(false)
      renderPage()
      expect(await screen.findByText('Could not load your settings.')).toBeInTheDocument()
    })

    it('disables the theme radios offline', async () => {
      stubApi()
      renderPage()
      await screen.findByLabelText('Name')
      setOnline(false)
      act(() => void window.dispatchEvent(new Event('offline')))
      expect(screen.getByLabelText('Dark')).toBeDisabled()
      expect(screen.getByText(/back online/i)).toBeInTheDocument()
    })
  })
})
