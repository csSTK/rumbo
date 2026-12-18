import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Tap = (event: { notification: { id?: string; data?: Record<string, unknown> } }) => void
let tap: Tap | undefined
const addListener = vi.fn(async (_name: string, cb: Tap) => {
  tap = cb
  return { remove: async () => undefined }
})
let native = true
let shell = false

vi.mock('@capacitor/push-notifications', () => ({ PushNotifications: { addListener } }))
vi.mock('./platform', () => ({ isNative: () => native, isShellOrigin: () => shell }))

let startPushTap: typeof import('./pushTap').startPushTap
const { safeAppPath } = await import('./pushTap')

beforeEach(async () => {
  vi.resetModules() // `started` is per module instance
  native = true
  shell = false
  tap = undefined
  ;({ startPushTap } = await import('./pushTap'))
})
afterEach(() => vi.clearAllMocks())

describe('safeAppPath', () => {
  it.each(['/trips/abc', '/trips/abc?day=3', '/trips/abc/bookings', '/trips/abc/bookings/b1', '/trips/abc/today'])('accepts %s', (path) => {
    expect(safeAppPath(path)).toBe(path)
  })

  it.each([
    'https://evil.example/trips/a',
    '//evil.example/x',
    '/\\evil.example',
    '\\\\evil.example',
    'javascript:alert(1)',
    'trips/abc',
    '/trips/a\nb',
    '/.//evil.com',
    '/a/..//evil.com',
    '/%2e//evil.com',
    '/%2E%2E//evil.com',
    '/%5cevil',
    '/x/../\\y',
    '',
    undefined,
    42,
  ])('rejects %j', (value) => {
    expect(safeAppPath(value)).toBeNull()
  })
})

describe('startPushTap', () => {
  it('navigates to the same-app path of a tapped notification', async () => {
    const navigate = vi.fn()
    await startPushTap(navigate)
    tap!({ notification: { id: 'n1', data: { url: '/trips/t1?day=2' } } })
    expect(navigate).toHaveBeenCalledWith('/trips/t1?day=2')
  })

  it('navigates to the booking path of a transport status notification', async () => {
    const navigate = vi.fn()
    await startPushTap(navigate)
    tap!({ notification: { id: 'n2', data: { url: '/trips/t1/bookings/b1' } } })
    expect(navigate).toHaveBeenCalledWith('/trips/t1/bookings/b1')
  })

  it('ignores absolute URLs, //host, backslash paths, javascript: and a missing url', async () => {
    const navigate = vi.fn()
    await startPushTap(navigate)
    for (const url of ['https://evil.example', '//evil.example', '/\\evil', 'javascript:alert(1)', undefined])
      tap!({ notification: { data: { url } } })
    tap!({ notification: {} })
    expect(navigate).not.toHaveBeenCalled()
  })

  it.each(['/.//evil.com', '/a/..//evil.com', '/%2e//evil.com', '/%2E%2E//evil.com', '/%5cevil', '/x/../\\y'])(
    'navigates nowhere for %s',
    async (url) => {
      const navigate = vi.fn()
      await startPushTap(navigate)
      tap!({ notification: { data: { url } } })
      expect(navigate).not.toHaveBeenCalled()
    },
  )

  it('handles a cold-start tap exactly once, however often it is delivered or started', async () => {
    const navigate = vi.fn()
    await startPushTap(navigate)
    await startPushTap(navigate)
    expect(addListener).toHaveBeenCalledOnce()
    const event = { notification: { id: 'cold', data: { url: '/trips/t1' } } }
    tap!(event)
    tap!(event)
    expect(navigate).toHaveBeenCalledOnce()
  })

  it('does nothing in the browser or on the shell origin', async () => {
    native = false
    await startPushTap(vi.fn())
    native = true
    shell = true
    await startPushTap(vi.fn())
    expect(addListener).not.toHaveBeenCalled()
  })
})
