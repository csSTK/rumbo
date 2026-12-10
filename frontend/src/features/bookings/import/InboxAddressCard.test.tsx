import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { InboxAddressCard } from './InboxAddressCard'

afterEach(() => vi.unstubAllGlobals())

const aiWithKey = {
  active_provider: 'anthropic',
  providers: [{ provider: 'anthropic', status: 'valid', hint: '…abcd', base_url: null, model: null, default_model: null }],
}
const aiWithoutKey = { active_provider: null, providers: [] }

function renderCard(respond: () => Response, aiState: unknown = aiWithKey) {
  // /ai-settings answers with the given state, everything else with `respond`.
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => Promise.resolve(String(url).includes('/ai-settings') ? Response.json(aiState) : respond())),
  )
  const root = createRootRoute()
  const page = createRoute({ getParentRoute: () => root, path: '/', component: InboxAddressCard })
  const ai = createRoute({ getParentRoute: () => root, path: '/settings/ai', component: () => null })
  const inbox = createRoute({ getParentRoute: () => root, path: '/inbox', component: () => null })
  const router = createRouter({ routeTree: root.addChildren([page, ai, inbox]), history: createMemoryHistory({ initialEntries: ['/'] }) })
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
}

describe('InboxAddressCard', () => {
  it('shows the address and copies it', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    renderCard(() => Response.json({ address: 'bookings+tok@rumbo.example' }))
    expect(await screen.findByText('bookings+tok@rumbo.example')).toBeInTheDocument()
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    await userEvent.click(screen.getByRole('button', { name: 'Copy' }))
    expect(writeText).toHaveBeenCalledWith('bookings+tok@rumbo.example')
    expect(await screen.findByText('Copied')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Review imported bookings' })).toHaveAttribute('href', '/inbox')
  })

  it('rotates the address after a confirm step and shows the new one', async () => {
    const fetchMock = vi.fn((url: string, init?: RequestInit) =>
      Promise.resolve(
        String(url).includes('/ai-settings')
          ? Response.json(aiWithKey)
          : init?.method === 'POST'
            ? Response.json({ address: 'bookings+new@rumbo.example' })
            : Response.json({ address: 'bookings+old@rumbo.example' }),
      ),
    )
    vi.stubGlobal('fetch', fetchMock)
    const root = createRootRoute()
    const page = createRoute({ getParentRoute: () => root, path: '/', component: InboxAddressCard })
    const router = createRouter({ routeTree: root.addChildren([page]), history: createMemoryHistory({ initialEntries: ['/'] }) })
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    )
    expect(await screen.findByText('bookings+old@rumbo.example')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'New address' }))
    // Nothing is sent until confirmed; the old address keeps working meanwhile.
    expect(fetchMock.mock.calls.some(([, i]) => i?.method === 'POST')).toBe(false)
    expect(screen.getByText(/old address stops working/i)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText(/old address stops working/i)).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'New address' }))
    await userEvent.click(screen.getByRole('button', { name: 'Replace address' }))
    expect(await screen.findByText('bookings+new@rumbo.example')).toBeInTheDocument()
    expect(screen.queryByText('bookings+old@rumbo.example')).toBeNull()
    const post = fetchMock.mock.calls.find(([, i]) => i?.method === 'POST')
    expect(String(post?.[0])).toContain('/inbox/address/rotate')
  })

  it('shows an alert and keeps the old address when rotating fails', async () => {
    const fetchMock = vi.fn((url: string, init?: RequestInit) =>
      Promise.resolve(
        String(url).includes('/ai-settings')
          ? Response.json(aiWithKey)
          : init?.method === 'POST'
            ? Response.json({ code: 'INTERNAL', message: 'boom' }, { status: 500 })
            : Response.json({ address: 'bookings+old@rumbo.example' }),
      ),
    )
    vi.stubGlobal('fetch', fetchMock)
    const root = createRootRoute()
    const page = createRoute({ getParentRoute: () => root, path: '/', component: InboxAddressCard })
    const router = createRouter({ routeTree: root.addChildren([page]), history: createMemoryHistory({ initialEntries: ['/'] }) })
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    )
    expect(await screen.findByText('bookings+old@rumbo.example')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'New address' }))
    await userEvent.click(screen.getByRole('button', { name: 'Replace address' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not change the address. Try again later.')
    // The old address is still the one on screen and the confirm step stays open for a retry.
    expect(screen.getByText('bookings+old@rumbo.example')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Replace address' })).toBeEnabled()
    expect(fetchMock.mock.calls.filter(([, i]) => i?.method === 'POST')).toHaveLength(1)
  })

  it('explains that an AI key is needed', async () => {
    renderCard(() => Response.json({ code: 'AI_KEY_REQUIRED', message: 'x' }, { status: 403 }))
    expect(await screen.findByText(/Add an AI key/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'AI settings' })).toHaveAttribute('href', '/settings/ai')
  })

  it('shows the AI key hint without requesting the address when no key is set', async () => {
    renderCard(() => Response.json({ address: 'bookings+tok@rumbo.example' }), aiWithoutKey)
    expect(await screen.findByText(/Add an AI key/)).toBeInTheDocument()
    const urls = vi.mocked(globalThis.fetch).mock.calls.map(([u]) => String(u))
    expect(urls.some((u) => u.includes('/inbox/address'))).toBe(false)
  })

  it('renders nothing when the inbox is not configured', async () => {
    renderCard(() => Response.json({ code: 'INBOX_NOT_CONFIGURED', message: 'x' }, { status: 503 }))
    await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 50))
    expect(screen.queryByRole('heading', { name: 'Booking import' })).toBeNull()
  })
})
