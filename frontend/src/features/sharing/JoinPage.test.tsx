import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { syncEngine } from '../../shared/offline/instance'
import { JoinPage } from './JoinPage'
import { takeReturnTo } from './returnTo'

vi.mock('../../shared/offline/instance', () => ({ syncEngine: { syncNow: vi.fn(() => Promise.resolve()) } }))
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}))

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  document.head.querySelectorAll('meta[name="referrer"]').forEach((m) => m.remove())
})

const preview = {
  trip_title: 'Portugal',
  owner_name: 'Ana',
  role: 'editor',
  start_date: '2027-05-03',
  end_date: '2027-05-10',
  already_member: false,
}

interface Stub {
  signedIn?: boolean
  previewStatus?: number
  previewCode?: string
  body?: Record<string, unknown>
  post?: { status: number; body: unknown }
}

function stubApi(stub: Stub = {}) {
  const fn = vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    if (url === '/api/auth/me') {
      return Promise.resolve(
        stub.signedIn === false
          ? Response.json({ code: 'unauthorized', message: 'no' }, { status: 401 })
          : Response.json({ id: 'u1', email: 'a@b.c', display_name: 'A', home_currency: 'EUR', locale: 'en', theme: 'system' }),
      )
    }
    if (url === '/api/join/tok' && method === 'GET') {
      return Promise.resolve(
        stub.previewStatus
          ? Response.json({ code: stub.previewCode ?? 'invite_link_invalid', message: 'bad' }, { status: stub.previewStatus })
          : Response.json({ ...preview, ...stub.body }),
      )
    }
    if (url === '/api/join/tok' && method === 'POST') {
      const post = stub.post ?? { status: 201, body: { trip_id: 'trip-9', joined: true } }
      return Promise.resolve(Response.json(post.body, { status: post.status }))
    }
    return Promise.reject(new Error(`unexpected ${method} ${url}`))
  })
  vi.stubGlobal('fetch', fn)
  return fn
}

const posts = (fn: ReturnType<typeof stubApi>) => fn.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST')

async function renderPage(props: { onJoined?: (id: string) => void; onNeedSignIn?: () => void } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await renderWithI18n(
    <QueryClientProvider client={client}>
      <JoinPage token="tok" onJoined={props.onJoined ?? vi.fn()} onNeedSignIn={props.onNeedSignIn ?? vi.fn()} />
    </QueryClientProvider>,
  )
  return client
}

describe('JoinPage preview', () => {
  it('shows the trip title, owner, role and dates and nothing else from the response', async () => {
    stubApi({ body: { extra_secret: 'LEAK', trip_id: 'trip-secret' } })
    const { container } = await (async () => {
      await renderPage()
      return { container: document.body }
    })()
    expect(await screen.findByRole('heading', { name: 'Portugal' })).toBeInTheDocument()
    expect(screen.getByText(/Ana/)).toBeInTheDocument()
    expect(screen.getByText(/editor/i)).toBeInTheDocument()
    expect(screen.getByText(/May 3.*May 10, 2027/)).toBeInTheDocument()
    expect(container.textContent).not.toContain('LEAK')
    expect(container.textContent).not.toContain('trip-secret')
  })

  it('shows a neutral line when the owner name is unknown', async () => {
    stubApi({ body: { owner_name: null } })
    await renderPage()
    await screen.findByRole('heading', { name: 'Portugal' })
    expect(screen.queryByText(/null/)).toBeNull()
    expect(screen.getByText(/invited to join this trip/i)).toBeInTheDocument()
  })

  it('keeps the token out of the document title and sets a no-referrer meta while mounted', async () => {
    stubApi()
    await renderPage()
    await screen.findByRole('heading', { name: 'Portugal' })
    expect(document.title).not.toContain('tok')
    expect(document.head.querySelector('meta[name="referrer"]')?.getAttribute('content')).toBe('no-referrer')
  })
})

describe('JoinPage loading and failures', () => {
  it('announces a loading text while the preview loads', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => undefined)))
    await renderPage()
    expect(screen.getByRole('status')).toHaveTextContent('Loading invite…')
  })

  it('shows a non-404 failure in the card with Retry and the start page link', async () => {
    const fn = stubApi({ previewStatus: 500, previewCode: 'internal_error' })
    await renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load this invite.')
    expect(screen.getByRole('link', { name: 'Go to start page' })).toHaveAttribute('href', '/')
    const before = fn.mock.calls.length
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(fn.mock.calls.length).toBeGreaterThan(before))
  })

  it('keeps the invite visible when a refetch fails on the network, but shows the invalid page on 404', async () => {
    const stub: Stub = {}
    stubApi(stub)
    const client = await renderPage()
    await screen.findByRole('heading', { name: 'Portugal' })
    stub.previewStatus = 500
    stub.previewCode = 'internal_error'
    await client.refetchQueries({ queryKey: ['join', 'preview', 'tok'] })
    await waitFor(() => expect(client.getQueryState(['join', 'preview', 'tok'])?.status).toBe('error'))
    expect(screen.getByRole('heading', { name: 'Portugal' })).toBeInTheDocument()
    expect(screen.queryByText('Could not load this invite.')).not.toBeInTheDocument()
    stub.previewStatus = 404
    stub.previewCode = 'invite_link_invalid'
    await client.refetchQueries({ queryKey: ['join', 'preview', 'tok'] })
    expect(await screen.findByRole('heading', { name: 'This invite link is no longer valid' })).toBeInTheDocument()
  })
})

describe('JoinPage invalid links', () => {
  it.each([
    [404, 'invite_link_invalid'],
    [404, 'not_found'],
  ])('shows the one invalid page for %s %s without a reason', async (status, code) => {
    stubApi({ previewStatus: status, previewCode: code })
    await renderPage()
    expect(await screen.findByRole('heading', { name: 'This invite link is no longer valid' })).toBeInTheDocument()
    expect(screen.queryByText('bad')).toBeNull()
    expect(screen.getByRole('link', { name: 'Go to start page' })).toHaveAttribute('href', '/')
    expect(screen.queryByRole('button')).toBeNull()
  })
})

describe('JoinPage signed out', () => {
  it('remembers the join path and goes to sign-in, and the hand-off returns to the preview', async () => {
    stubApi({ signedIn: false, body: { already_member: null } })
    const onNeedSignIn = vi.fn()
    await renderPage({ onNeedSignIn })
    expect(await screen.findByText(/email invite/i)).toBeInTheDocument()
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in to join' }))
    expect(onNeedSignIn).toHaveBeenCalledTimes(1)
    expect(takeReturnTo()).toEqual({ path: '/join/tok', search: {} })
  })
})

describe('JoinPage signed in', () => {
  it('sends no POST on load and one POST on Join trip, then syncs and navigates to the trip', async () => {
    const fn = stubApi()
    const onJoined = vi.fn()
    await renderPage({ onJoined })
    const button = await screen.findByRole('button', { name: 'Join trip' })
    expect(posts(fn)).toHaveLength(0)
    await userEvent.click(button)
    await waitFor(() => expect(onJoined).toHaveBeenCalledWith('trip-9'))
    expect(posts(fn)).toHaveLength(1)
    expect(syncEngine.syncNow).toHaveBeenCalled()
  })

  it('offers Open trip for an existing member, sends no POST on load and navigates on click', async () => {
    const fn = stubApi({ body: { already_member: true }, post: { status: 200, body: { trip_id: 'trip-3', joined: false } } })
    const onJoined = vi.fn()
    await renderPage({ onJoined })
    const open = await screen.findByRole('button', { name: 'Open trip' })
    expect(screen.queryByRole('button', { name: 'Join trip' })).toBeNull()
    expect(posts(fn)).toHaveLength(0)
    await userEvent.click(open)
    await waitFor(() => expect(onJoined).toHaveBeenCalledWith('trip-3'))
  })

  it('shows the coded message when the trip is full', async () => {
    stubApi({ post: { status: 409, body: { code: 'trip_full', message: 'This trip is full' } } })
    const onJoined = vi.fn()
    await renderPage({ onJoined })
    await userEvent.click(await screen.findByRole('button', { name: 'Join trip' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('This trip has reached its member limit.')
    expect(onJoined).not.toHaveBeenCalled()
  })

  it('shows the rate limit message on 429', async () => {
    stubApi({ post: { status: 429, body: { code: 'rate_limited', message: 'Too many attempts. Try again later.' } } })
    await renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Join trip' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many requests. Try again in a moment.')
  })

  it('sends a 401 on join to sign-in with the path remembered', async () => {
    stubApi({ post: { status: 401, body: { code: 'unauthorized', message: 'no' } } })
    const onNeedSignIn = vi.fn()
    await renderPage({ onNeedSignIn })
    await userEvent.click(await screen.findByRole('button', { name: 'Join trip' }))
    await waitFor(() => expect(onNeedSignIn).toHaveBeenCalled())
    expect(takeReturnTo()?.path).toBe('/join/tok')
  })

  it('disables Join trip offline and says why', async () => {
    stubApi()
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await renderPage()
    const button = await screen.findByRole('button', { name: 'Join trip' })
    expect(button).toBeDisabled()
    const hint = screen.getByText(/offline/i)
    expect(hint).toHaveAttribute('aria-live', 'polite')
    expect(button).toHaveAccessibleDescription(hint.textContent ?? '')
  })
})
