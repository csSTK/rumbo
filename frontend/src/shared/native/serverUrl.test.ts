import { beforeEach, describe, expect, it, vi } from 'vitest'

const store = vi.hoisted(() => new Map<string, string>())
const restart = vi.hoisted(() => vi.fn(async () => undefined))
const setServer = vi.hoisted(() => vi.fn())
const clearServer = vi.hoisted(() => vi.fn())

// The native shell: setServer and clearServer store and restart themselves; server() reads what is stored.
vi.mock('@capacitor/core', async () => {
  const { trapPlugin } = await import('../../test/pluginTrap')
  return {
    registerPlugin: () =>
      trapPlugin({ server: async () => ({ value: store.get('server') ?? null }), setServer, clearServer, restart }),
  }
})

import { clearServerUrl, getServerUrl, restartShell, setServerUrl } from './serverUrl'

beforeEach(() => {
  store.clear()
  restart.mockClear()
  setServer.mockReset().mockImplementation(async ({ url }: { url: string }) => void store.set('server', url))
  clearServer.mockReset().mockImplementation(async () => void store.delete('server'))
})

describe('serverUrl', () => {
  it('returns null while none is stored', async () => {
    expect(await getServerUrl()).toBeNull()
  })

  it('sends the origin to RumboShell.setServer (which restarts the WebView itself) and reads it back', async () => {
    await setServerUrl('https://rumbo.example.com')
    expect(setServer).toHaveBeenCalledWith({ url: 'https://rumbo.example.com' })
    expect(await getServerUrl()).toBe('https://rumbo.example.com')
    expect(restart).not.toHaveBeenCalled()
  })

  it('restartShell calls RumboShell.restart', async () => {
    await restartShell()
    expect(restart).toHaveBeenCalledTimes(1)
  })

  it('stores only the origin of what was typed', async () => {
    await setServerUrl('  https://rumbo.example.com/login?x=1#top ')
    expect(setServer).toHaveBeenCalledWith({ url: 'https://rumbo.example.com' })
  })

  it('calls RumboShell.clearServer to return to the bundled app', async () => {
    await setServerUrl('https://rumbo.example.com')
    await clearServerUrl()
    expect(clearServer).toHaveBeenCalledTimes(1)
    expect(await getServerUrl()).toBeNull()
  })

  it.each(['javascript:alert(1)', 'http://rumbo.example.com', 'ftp://rumbo.example.com', 'not a url', ''])(
    'rejects %s without storing it',
    async (value) => {
      await expect(setServerUrl(value)).rejects.toThrow()
      expect(setServer).not.toHaveBeenCalled()
      expect(await getServerUrl()).toBeNull()
    },
  )

  it('accepts cleartext http for the emulator host and localhost only', async () => {
    await setServerUrl('http://10.0.2.2:5173')
    expect(await getServerUrl()).toBe('http://10.0.2.2:5173')
    await setServerUrl('http://localhost:8080')
    expect(await getServerUrl()).toBe('http://localhost:8080')
  })

  it('ignores a stored value that is not an acceptable URL', async () => {
    store.set('server', 'javascript:alert(1)')
    expect(await getServerUrl()).toBeNull()
  })
})
