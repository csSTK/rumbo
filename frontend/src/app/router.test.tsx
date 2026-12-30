import { RouterProvider } from '@tanstack/react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory } from '@tanstack/react-router'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { rememberReturnTo } from '../features/sharing/returnTo'
import { createAppRouter } from './router'
import { redirectIfSignedIn } from '../features/auth/guard'
import { LAZY_CHUNK_TIMEOUT } from '../test/waits'

vi.mock('../features/auth/guard', async (importOriginal) => {
  const original = await importOriginal<typeof import('../features/auth/guard')>()
  return { ...original, redirectIfSignedIn: vi.fn(original.redirectIfSignedIn) }
})

vi.mock('../shared/offline/wipe', () => {
  let pending: Promise<void> | null = null
  return {
    holdWipe: (p: Promise<void> | null) => void (pending = p),
    whenWiped: () => pending ?? Promise.resolve(),
    wipeLocalData: vi.fn(),
  }
})

const crash = vi.hoisted(() => ({ on: false }))
vi.mock('../features/sharing/SharedTripPage', async (importOriginal) => {
  const original = await importOriginal<typeof import('../features/sharing/SharedTripPage')>()
  return {
    SharedTripPage: (props: Parameters<typeof original.SharedTripPage>[0]) => {
      if (crash.on) throw new Error('secret internal detail')
      return original.SharedTripPage(props)
    },
  }
})

afterEach(() => {
  vi.unstubAllGlobals()
  sessionStorage.clear()
})

function mockMe(response: Response | Error) {
  const fn = vi.fn((url: string) =>
    url === '/api/auth/me'
      ? response instanceof Error
        ? Promise.reject(response)
        : Promise.resolve(response)
      : url === '/api/trips'
        ? Promise.resolve(Response.json([]))
        : Promise.reject(new Error(`unexpected ${url}`)),
  )
  vi.stubGlobal('fetch', fn)
}

function renderAt(path: string) {
  const client = new QueryClient()
  const router = createAppRouter(client, createMemoryHistory({ initialEntries: [path] }))
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
  return router
}

const unauthorized = () =>
  Response.json({ code: 'unauthorized', message: 'Not signed in' }, { status: 401 })

describe('auth guard', () => {
  it('redirects to login only after a pending wipe finished', async () => {
    const { holdWipe } = (await import('../shared/offline/wipe')) as unknown as {
      holdWipe: (p: Promise<void> | null) => void
    }
    let done!: () => void
    holdWipe(new Promise<void>((r) => (done = r)))
    mockMe(unauthorized())
    const router = renderAt('/')
    await new Promise((r) => setTimeout(r, 50))
    expect(router.state.location.pathname).not.toBe('/login')
    expect(screen.queryByRole('heading', { name: 'Sign in to Rumbo' })).toBeNull()
    done()
    expect(await screen.findByRole('heading', { name: 'Sign in to Rumbo' })).toBeInTheDocument()
    holdWipe(null)
  })

  it('redirects an unauthenticated visitor from / to the sign-in screen', async () => {
    mockMe(unauthorized())
    const router = renderAt('/')
    expect(await screen.findByRole('heading', { name: 'Sign in to Rumbo' })).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/login')
  })

  it('shows the trip list to a signed-in user', async () => {
    mockMe(Response.json({ id: '1', email: 'a@b.c', display_name: null }))
    renderAt('/')
    expect(await screen.findByRole('heading', { name: 'Find your course.' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument()
  })

  it('sends a signed-in user away from /login to /', async () => {
    mockMe(Response.json({ id: '1', email: 'a@b.c', display_name: null }))
    const router = renderAt('/login')
    expect(await screen.findByRole('heading', { name: 'Find your course.' })).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/')
  })

  it('forgets a pending login code when a signed-in visit to /login redirects away', async () => {
    sessionStorage.setItem('rumbo.login.codePending', String(Date.now()))
    mockMe(Response.json({ id: '1', email: 'a@b.c', display_name: null }))
    const router = renderAt('/login')
    expect(await screen.findByRole('heading', { name: 'Find your course.' })).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/')
    expect(sessionStorage.getItem('rumbo.login.codePending')).toBeNull()
  })

  it('keeps a pending login code when the /login guard fails with a non-redirect error', async () => {
    sessionStorage.setItem('rumbo.login.codePending', String(Date.now()))
    vi.mocked(redirectIfSignedIn).mockRejectedValueOnce(new Error('guard failed'))
    mockMe(unauthorized())
    renderAt('/login')
    await waitFor(() => expect(redirectIfSignedIn).toHaveBeenCalled())
    await vi.mocked(redirectIfSignedIn).mock.results[0]?.value?.catch(() => {})
    expect(sessionStorage.getItem('rumbo.login.codePending')).not.toBeNull()
  })

  it('shows the expired-link state for /login?error=invalid_link', async () => {
    mockMe(unauthorized())
    renderAt('/login?error=invalid_link')
    expect(await screen.findByRole('alert')).toHaveTextContent(/expired or invalid/i)
  })

  it('keeps the app usable offline: a network failure does not bounce to sign-in', async () => {
    mockMe(new TypeError('Failed to fetch'))
    renderAt('/')
    expect(await screen.findByRole('heading', { name: 'Find your course.' })).toBeInTheDocument()
  })
})

describe('sign-in returns to the guarded deep link', () => {
  it('remembers a trip deep link and returns to it once signed in', async () => {
    localStorage.clear()
    mockMe(unauthorized())
    renderAt('/trips/abc')
    expect(await screen.findByRole('heading', { name: 'Sign in to Rumbo' })).toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem('rumbo.returnTo') ?? '{}').path).toBe('/trips/abc')
    localStorage.clear()
  })

  it('remembers allowlisted search params of a deep link and drops others', async () => {
    localStorage.clear()
    mockMe(unauthorized())
    renderAt('/trips/abc?overview=true&view=map&next=//evil.com')
    expect(await screen.findByRole('heading', { name: 'Sign in to Rumbo' })).toBeInTheDocument()
    const stored = JSON.parse(localStorage.getItem('rumbo.returnTo') ?? '{}')
    expect(stored.path).toBe('/trips/abc')
    expect(stored.search).toEqual({ overview: 'true', view: 'map' })
    localStorage.clear()
  })

  it('returns to the remembered page when the magic link lands on /', async () => {
    // Not a trip page: it would mount the map, which needs WebGL (absent in jsdom).
    rememberReturnTo('/settings/ai')
    const fn = vi.fn((url: string) =>
      url === '/api/auth/me'
        ? Promise.resolve(Response.json({ id: '1', email: 'a@b.c', display_name: null }))
        : Promise.resolve(Response.json([])),
    )
    vi.stubGlobal('fetch', fn)
    const router = renderAt('/')
    await vi.waitFor(() => expect(router.state.location.pathname).toBe('/settings/ai'))
    expect(localStorage.getItem('rumbo.returnTo')).toBeNull()
    localStorage.clear()
  })
})

describe('ai settings route', () => {
  it('guards /settings/ai like the other pages', async () => {
    mockMe(unauthorized())
    const router = renderAt('/settings/ai')
    expect(await screen.findByRole('heading', { name: 'Sign in to Rumbo' })).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/login')
  })
})

describe('calendar sync route', () => {
  it('guards /settings/calendar like the other pages', async () => {
    mockMe(unauthorized())
    const router = renderAt('/settings/calendar?result=connected')
    expect(await screen.findByRole('heading', { name: 'Sign in to Rumbo' })).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/login')
  })
})

describe('visited route', () => {
  it('guards /visited like the other pages', async () => {
    mockMe(unauthorized())
    const router = renderAt('/visited')
    expect(await screen.findByRole('heading', { name: 'Sign in to Rumbo' })).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/login')
  })

  it("shows Where I've been to a signed-in user", async () => {
    const fn = vi.fn((url: string) =>
      url === '/api/auth/me'
        ? Promise.resolve(Response.json({ id: 'u1', email: 'a@b.c', display_name: null, home_currency: 'EUR', locale: 'en', theme: 'system' }))
        : url === '/api/me/visited'
          ? Promise.resolve(Response.json({ years: [], stats: { countries: 0, places: 0, trips: 0, nights: 0, km_driven: 0, km_other: 0, first_trip: null, latest_trip: null }, stats_by_year: {}, countries: [], places: [], trips: [] }))
          : Promise.reject(new Error(`unexpected ${url}`)),
    )
    vi.stubGlobal('fetch', fn)
    const router = renderAt('/visited')
    expect(await screen.findByRole('heading', { name: "Where I've been" }, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/visited')
  })
})

describe('templates route', () => {
  it('guards /templates like the other pages', async () => {
    mockMe(unauthorized())
    const router = renderAt('/templates')
    expect(await screen.findByRole('heading', { name: 'Sign in to Rumbo' })).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/login')
  })

  it('shows My templates to a signed-in user', async () => {
    const fn = vi.fn((url: string) =>
      url === '/api/auth/me'
        ? Promise.resolve(Response.json({ id: 'u1', email: 'a@b.c', display_name: null, home_currency: 'EUR', locale: 'en', theme: 'system' }))
        : url === '/api/templates'
          ? Promise.resolve(Response.json([]))
          : Promise.reject(new Error(`unexpected ${url}`)),
    )
    vi.stubGlobal('fetch', fn)
    const router = renderAt('/templates')
    expect(await screen.findByRole('heading', { name: 'My templates' })).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/templates')
  })
})

describe('trip routes', () => {
  it.each([
    [{ day: 'd2' }, { day: 'd2' }],
    [{ overview: 'true', day: 'd2' }, { overview: true, day: 'd2' }],
    [{ day: 5 }, {}],
    [{ day: true }, {}],
    [{ day: '' }, {}],
    [{ day: ['a'] }, {}],
    [{ day: null }, {}],
    [{}, {}],
  ])('validateSearch of the trip route turns %j into %j', (raw, expected) => {
    const router = createAppRouter(new QueryClient(), createMemoryHistory({ initialEntries: ['/'] }))
    const route = router.routesById['/trips/$tripId/'] as unknown as { options: { validateSearch: (s: Record<string, unknown>) => unknown } }
    expect(route.options.validateSearch(raw)).toEqual(expected)
  })

  it('guards /trips/$tripId like the other pages', async () => {
    mockMe(unauthorized())
    const router = renderAt('/trips/abc')
    expect(await screen.findByRole('heading', { name: 'Sign in to Rumbo' })).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/login')
  })

  it('guards /trips/$tripId/members like the other pages', async () => {
    mockMe(unauthorized())
    const router = renderAt('/trips/abc/members')
    expect(await screen.findByRole('heading', { name: 'Sign in to Rumbo' })).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/login')
  })

  it.each([
    '/trips/abc/today',
    '/trips/abc/budget',
    '/trips/abc/checklist',
    '/trips/abc/wishlist',
    '/trips/abc/story',
    '/trips/abc/bookings',
    '/trips/abc/bookings/new',
    '/trips/abc/bookings/b1',
  ])(
    'guards %s like the other pages',
    async (path) => {
      mockMe(unauthorized())
      const router = renderAt(path)
      expect(await screen.findByRole('heading', { name: 'Sign in to Rumbo' })).toBeInTheDocument()
      expect(router.state.location.pathname).toBe('/login')
    },
  )
})

describe('shared trip route', () => {
  it('is public: an anonymous visitor sees the shared trip without being sent to sign-in', async () => {
    const fn = vi.fn((url: string) =>
      url === '/api/shared/tok'
        ? Promise.resolve(Response.json({ trip: { title: 'Portugal', start_date: null, end_date: null, travel_style: 'road_trip' }, days: [], legs: [] }))
        : Promise.reject(new Error(`unexpected ${url}`)),
    )
    vi.stubGlobal('fetch', fn)
    const router = renderAt('/shared/tok')
    expect(await screen.findByRole('heading', { name: 'Portugal' }, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/shared/tok')
    expect(fn.mock.calls.some(([u]) => u === '/api/auth/me')).toBe(false)
  })

  it('returns to the shared page after sign-in', async () => {
    rememberReturnTo('/shared/tok')
    const fn = vi.fn((url: string) =>
      url === '/api/auth/me'
        ? Promise.resolve(Response.json({ id: '1', email: 'a@b.c', display_name: null }))
        : url === '/api/shared/tok'
          ? Promise.resolve(Response.json({ trip: { title: 'Portugal', start_date: null, end_date: null, travel_style: 'road_trip' }, days: [], legs: [] }))
          : Promise.reject(new Error(`unexpected ${url}`)),
    )
    vi.stubGlobal('fetch', fn)
    const router = renderAt('/')
    expect(await screen.findByRole('heading', { name: 'Portugal' }, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/shared/tok')
    localStorage.clear()
  })
})

describe('not found and route errors', () => {
  it('shows a styled not-found page with a way home for an unknown path', async () => {
    mockMe(Response.json({ id: 'u1', email: 'a@b.c' }))
    renderAt('/no/such/page')
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to your trips' })).toHaveAttribute('href', '/')
  })

  it('shows the not-found page without a session too', async () => {
    mockMe(unauthorized())
    const router = renderAt('/no/such/page')
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/no/such/page')
  })

  it('shows an error page without the stack trace and logs the error', async () => {
    mockMe(Response.json({ id: 'u1', email: 'a@b.c' }))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    crash.on = true
    renderAt('/shared/abc')
    expect(await screen.findByRole('heading', { name: 'Something went wrong' })).toBeInTheDocument()
    expect(screen.queryByText(/secret internal detail/)).toBeNull()
    expect(screen.getByRole('link', { name: 'Back to your trips' })).toHaveAttribute('href', '/')
    expect(log).toHaveBeenCalled()
    // Try again re-renders the route.
    crash.on = false
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(screen.queryByRole('heading', { name: 'Something went wrong' })).toBeNull()
    log.mockRestore()
  })
})
