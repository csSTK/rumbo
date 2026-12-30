import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Runs the native helpers against the REAL @capacitor/core plugin proxies (registerPlugin) with only the native
// bridge stubbed. A Capacitor plugin is a Proxy whose `then` is not implemented, so a promise resolved with one
// never settles: a helper that returns a plugin from an async function hangs on a device but not against the plain
// object mocks of the other tests.

const api = vi.hoisted(() => ({
  registerNativeSubscription: vi.fn(async () => undefined),
  removeNativeSubscription: vi.fn(async () => undefined),
}))
vi.mock('../../features/notifications/api', () => api)

// Stand-ins for what the native shell stores.
const SERVER = 'server'
const ENABLED = 'enabled'
const TOKEN = 'token'
const store = new Map<string, string>()
const calls: string[] = []
type Win = { Capacitor?: unknown; androidBridge?: unknown }

function installBridge() {
  const header = (name: string, methods: Array<[string, 'promise' | 'callback']>) => ({
    name,
    methods: methods.map(([n, rtype]) => ({ name: n, rtype })),
  })
  const listeners = new Map<string, (data: unknown) => void>()
  ;(window as unknown as Win).androidBridge = {}
  ;(window as unknown as Win).Capacitor = {
    isNativePlatform: () => true,
    getPlatform: () => 'android',
    PluginHeaders: [
      header('RumboShell', [
        ['restart', 'promise'],
        ['server', 'promise'],
        ['setServer', 'promise'],
        ['clearServer', 'promise'],
        ['pushState', 'promise'],
        ['setPush', 'promise'],
        ['clearPush', 'promise'],
      ]),
      header('PushNotifications', [
        ['checkPermissions', 'promise'],
        ['requestPermissions', 'promise'],
        ['register', 'promise'],
        ['unregister', 'promise'],
        ['addListener', 'callback'],
        ['removeListener', 'promise'],
      ]),
    ],
    nativePromise: async (plugin: string, method: string, options: { url?: string; token?: string } = {}) => {
      calls.push(`${plugin}.${method}`)
      if (plugin === 'RumboShell') {
        if (method === 'server') return { value: store.get(SERVER) ?? null }
        if (method === 'setServer') store.set(SERVER, options.url!)
        if (method === 'clearServer') store.delete(SERVER)
        if (method === 'pushState') return { enabled: store.get(ENABLED) === '1', token: store.get(TOKEN) ?? null }
        if (method === 'setPush') {
          store.set(TOKEN, options.token!)
          store.set(ENABLED, '1')
        }
        if (method === 'clearPush') {
          store.delete(TOKEN)
          store.delete(ENABLED)
        }
        return {}
      }
      if (method === 'checkPermissions' || method === 'requestPermissions') return { receive: 'granted' }
      if (method === 'register') queueMicrotask(() => listeners.get('registration')?.({ value: 'tok-1' }))
      return {}
    },
    nativeCallback: (_plugin: string, method: string, options: { eventName: string }, callback: (data: unknown) => void) => {
      if (method === 'addListener') listeners.set(options.eventName, callback)
      return 'cb-1'
    },
  }
}

/** Fails (instead of hanging the test run) when the promise does not settle within a short time. */
async function settles<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const hang = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('never settled (a plugin proxy was used as a promise value)')), 500)
  })
  try {
    return await Promise.race([promise, hang])
  } finally {
    clearTimeout(timer)
  }
}

beforeEach(() => {
  vi.resetModules()
  store.clear()
  calls.length = 0
  api.registerNativeSubscription.mockClear()
  api.removeNativeSubscription.mockClear()
  installBridge()
})
afterEach(() => {
  delete (window as unknown as Win).Capacitor
  delete (window as unknown as Win).androidBridge
})

describe('serverUrl with the real plugin proxies', () => {
  it('stores, reads and clears the server and restarts the shell', async () => {
    const { getServerUrl, setServerUrl, clearServerUrl } = await import('./serverUrl')
    expect(await settles(getServerUrl())).toBeNull()
    await settles(setServerUrl('https://rumbo.example.org'))
    expect(await settles(getServerUrl())).toBe('https://rumbo.example.org')
    await settles(clearServerUrl())
    expect(await settles(getServerUrl())).toBeNull()
    expect(calls).toContain('RumboShell.setServer')
    expect(calls).toContain('RumboShell.clearServer')
  })
})

describe('native push with the real plugin proxies', () => {
  it('enables, resumes, refreshes the token and disables', async () => {
    const push = await import('./pushNotifications')
    expect(await settles(push.enableNativePush('android'))).toBe('enabled')
    expect(api.registerNativeSubscription).toHaveBeenCalledWith({ platform: 'android', token: 'tok-1' })
    expect(store.get(TOKEN)).toBe('tok-1')
    expect(await settles(push.nativePushState())).toEqual({ permission: 'granted', enabled: true })

    // Resume after the OS rotated the token: the old one is removed from the server.
    store.set(TOKEN, 'old')
    await settles(push.resumeNativePush('android'))
    expect(api.removeNativeSubscription).toHaveBeenCalledWith('old')

    await settles(push.disableNativePush())
    expect(store.has(ENABLED)).toBe(false)
    expect(calls).toContain('PushNotifications.unregister')
  })
})
