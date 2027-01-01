import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import type { CalendarAccount } from './api'
import { CalendarAccountPage } from './CalendarAccountPage'

const native = vi.hoisted(() => ({ value: true }))
vi.mock('../../shared/native/platform', () => ({ isNative: () => native.value, nativePlatform: () => 'android' }))

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('../../shared/api/apiFetch', async (orig) => ({
  ...(await orig<typeof import('../../shared/api/apiFetch')>()),
  apiFetch,
}))

const NONE: CalendarAccount = { provider: null, hint: null, status: null, providers_available: ['google', 'caldav'] }
const GOOGLE_RECONNECT: CalendarAccount = { ...NONE, provider: 'google', hint: 'ada@gmail.com', status: 'reconnect_needed' }

function serve(account: CalendarAccount) {
  apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    if (`${init?.method ?? 'GET'} ${path}` === 'GET /me/calendar-account') return account
    throw new Error(`unexpected ${path}`)
  })
}

async function renderPage(language: 'en' | 'de' | 'es' | 'fr' = 'en') {
  const root = createRootRoute()
  const page = createRoute({ getParentRoute: () => root, path: '/settings/calendar', component: CalendarAccountPage })
  const settings = createRoute({ getParentRoute: () => root, path: '/settings', component: () => null })
  const router = createRouter({
    routeTree: root.addChildren([page, settings]),
    history: createMemoryHistory({ initialEntries: ['/settings/calendar'] }),
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await renderWithI18n(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
    { language },
  )
}

beforeEach(() => {
  apiFetch.mockReset()
  native.value = true
})

describe('CalendarAccountPage in the native apps', () => {
  it('explains that Google is connected in a browser and offers no Connect Google button', async () => {
    serve(NONE)
    await renderPage()
    expect(await screen.findByText(/Google is connected from Rumbo in a browser/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Connect Google' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Connect CalDAV' })).toBeInTheDocument()
  })

  it.each([
    ['de', /Google verbindest du in Rumbo im Browser/],
    ['es', /Google se conecta desde Rumbo en un navegador/],
    ['fr', /Google se connecte depuis Rumbo dans un navigateur/],
  ] as const)('has the hint in %s', async (language, hint) => {
    serve(NONE)
    await renderPage(language)
    expect(await screen.findByText(hint)).toBeInTheDocument()
  })

  it('keeps a connected Google account usable: status and Disconnect stay, Reconnect becomes the hint', async () => {
    serve(GOOGLE_RECONNECT)
    await renderPage()
    expect(await screen.findByText('ada@gmail.com')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reconnect' })).not.toBeInTheDocument()
    expect(screen.getByText(/Google is connected from Rumbo in a browser/)).toBeInTheDocument()
  })

  it('keeps Connect Google in the browser', async () => {
    native.value = false
    serve(NONE)
    await renderPage()
    expect(await screen.findByRole('button', { name: 'Connect Google' })).toBeInTheDocument()
    expect(screen.queryByText(/Google is connected from Rumbo in a browser/)).not.toBeInTheDocument()
  })

  it('keeps Reconnect for a Google account in the browser', async () => {
    native.value = false
    serve(GOOGLE_RECONNECT)
    await renderPage()
    expect(await screen.findByRole('button', { name: 'Reconnect' })).toBeInTheDocument()
  })
})
