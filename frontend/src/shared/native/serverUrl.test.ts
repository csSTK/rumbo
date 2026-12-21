import { beforeEach, describe, expect, it, vi } from 'vitest'

const store = vi.hoisted(() => new Map<string, string>())
const restart = vi.hoisted(() => vi.fn(async () => undefined))

vi.mock('@capacitor/preferences', async () => ({
  Preferences: (await import('../../test/pluginTrap')).trapPlugin({
    get: async ({ key }: { key: string }) => ({ value: store.get(key) ?? null }),
    set: async ({ key, value }: { key: string; value: string }) => void store.set(key, value),
    remove: async ({ key }: { key: string }) => void store.delete(key),
  }),
}))
vi.mock('@capacitor/core', () => ({ registerPlugin: () => ({ restart }) }))

import { clearServerUrl, getServerUrl, setServerUrl } from './serverUrl'

beforeEach(() => {
  store.clear()
  restart.mockClear()
})

describe('serverUrl', () => {
  it('returns null while none is stored', async () => {
    expect(await getServerUrl()).toBeNull()
  })

  it('round-trips a stored server and restarts the WebView on it', async () => {
    await setServerUrl('https://rumbo.example.com')
    expect(await getServerUrl()).toBe('https://rumbo.example.com')
    expect(restart).toHaveBeenCalledTimes(1)
  })

  it('stores only the origin of what was typed', async () => {
    await setServerUrl('  https://rumbo.example.com/login?x=1#top ')
    expect(await getServerUrl()).toBe('https://rumbo.example.com')
  })

  it('clears the stored server and restarts the WebView on the bundled app', async () => {
    await setServerUrl('https://rumbo.example.com')
    restart.mockClear()
    await clearServerUrl()
    expect(await getServerUrl()).toBeNull()
    expect(restart).toHaveBeenCalledTimes(1)
  })

  it.each(['javascript:alert(1)', 'http://rumbo.example.com', 'ftp://rumbo.example.com', 'not a url', ''])(
    'rejects %s without storing it',
    async (value) => {
      await expect(setServerUrl(value)).rejects.toThrow()
      expect(await getServerUrl()).toBeNull()
      expect(restart).not.toHaveBeenCalled()
    },
  )

  it('accepts cleartext http for the emulator host and localhost only', async () => {
    await setServerUrl('http://10.0.2.2:5173')
    expect(await getServerUrl()).toBe('http://10.0.2.2:5173')
    await setServerUrl('http://localhost:8080')
    expect(await getServerUrl()).toBe('http://localhost:8080')
  })

  it('ignores a stored value that is not an acceptable URL', async () => {
    store.set('rumbo.serverUrl', 'javascript:alert(1)')
    expect(await getServerUrl()).toBeNull()
  })
})
