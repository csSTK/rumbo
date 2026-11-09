import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SettingsPage } from './SettingsPage'

const me = {
  id: 'u1',
  email: 'ada@example.com',
  display_name: 'Ada',
  home_currency: 'EUR',
  locale: 'en',
  theme: 'system',
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.documentElement.removeAttribute('data-theme')
  localStorage.clear()
})

function stubApi(patch: (body: Record<string, unknown>) => Response = (b) => Response.json({ ...me, ...b })) {
  const fn = vi.fn((url: string, init?: RequestInit) => {
    if (url !== '/api/me') return Promise.reject(new Error(`unexpected ${url}`))
    if (init?.method === 'PATCH') return Promise.resolve(patch(JSON.parse(init.body as string)))
    return Promise.resolve(Response.json(me))
  })
  vi.stubGlobal('fetch', fn)
  return fn
}

function patches(fn: ReturnType<typeof stubApi>) {
  return fn.mock.calls
    .filter(([, init]) => init?.method === 'PATCH')
    .map(([, init]) => JSON.parse(init!.body as string))
}

function renderPage() {
  const root = createRootRoute()
  const page = createRoute({ getParentRoute: () => root, path: '/', component: SettingsPage })
  const ai = createRoute({ getParentRoute: () => root, path: '/settings/ai', component: () => null })
  const router = createRouter({
    routeTree: root.addChildren([page, ai]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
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
  })

  it('switches the theme immediately and persists it', async () => {
    const fn = stubApi()
    renderPage()
    await userEvent.click(await screen.findByRole('radio', { name: 'Dark' }))
    expect(document.documentElement.dataset.theme).toBe('dark')
    await waitFor(() => expect(patches(fn)).toEqual([{ theme: 'dark' }]))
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
})
