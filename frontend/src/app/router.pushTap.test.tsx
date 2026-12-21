import { QueryClient } from '@tanstack/react-query'
import { createMemoryHistory } from '@tanstack/react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAppRouter } from './router'

type Tap = (event: { notification: { id?: string; data?: Record<string, unknown> } }) => void
const { listener } = vi.hoisted(() => ({ listener: { tap: undefined as unknown } }))

vi.mock('@capacitor/push-notifications', () => ({
  PushNotifications: {
    addListener: vi.fn(async (_name: string, cb: unknown) => {
      listener.tap = cb
      return { remove: async () => undefined }
    }),
  },
}))
vi.mock('../shared/native/platform', () => ({ isNative: () => true, isShellOrigin: () => false }))

const ME = { id: 'u1', email: 'ada@example.com', display_name: null, locale: 'en', theme: null, home_currency: 'EUR' }
let signedIn = false

beforeEach(() => {
  localStorage.clear()
  signedIn = false
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/auth/me'))
        return signedIn ? Response.json(ME) : Response.json({ code: 'not_authenticated', message: 'x' }, { status: 401 })
      return Response.json({}, { status: 404 })
    }),
  )
})
afterEach(() => vi.unstubAllGlobals())

describe('push tap while signed out', () => {
  it('goes to the sign-in screen, and after sign-in returns to the tapped trip path', async () => {
    vi.resetModules() // pushTap's `started` is per module instance
    const { startPushTap } = await import('../shared/native/pushTap')
    const client = new QueryClient()
    const router = createAppRouter(client, createMemoryHistory({ initialEntries: ['/login'] }))
    await router.load()
    await startPushTap((path) => router.history.push(path))

    ;(listener.tap as Tap)({ notification: { id: 'n1', data: { url: '/trips/t1' } } })
    await vi.waitFor(() => expect(router.state.location.pathname).toBe('/login'))
    await router.load()
    expect(router.state.location.pathname).toBe('/login')
    expect(JSON.parse(localStorage.getItem('rumbo.returnTo')!)).toMatchObject({ path: '/trips/t1' })

    // Signing in lands on "/", which takes the remembered path.
    signedIn = true
    await router.navigate({ to: '/' })
    await vi.waitFor(() => expect(router.state.location.pathname).toBe('/trips/t1'))
    expect(localStorage.getItem('rumbo.returnTo')).toBeNull()
  })
})
