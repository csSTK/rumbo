import { afterEach, describe, expect, it, vi } from 'vitest'

const info = vi.hoisted(() => vi.fn())
const httpGet = vi.hoisted(() => vi.fn())
vi.mock('@capacitor/core', () => ({
  registerPlugin: () => ({ info }),
  CapacitorHttp: { get: httpGet },
}))

import { getShellInfo, nativeGet } from './shellInfo'

const win = window as unknown as { Capacitor?: { isNativePlatform: () => boolean; getPlatform: () => string } }
afterEach(() => {
  delete win.Capacitor
  info.mockReset()
  httpGet.mockReset()
})

describe('getShellInfo', () => {
  it('reports the iOS domain list lower-cased and the debug flag', async () => {
    win.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios' }
    info.mockResolvedValue({ debuggable: true, domains: [' Rumbo.Example.org ', '', 3] })
    expect(await getShellInfo()).toEqual({
      platform: 'ios',
      debuggable: true,
      allowedDomains: ['rumbo.example.org'],
      unreachable: false,
      host: null,
    })
  })

  it('ignores a domain list on Android', async () => {
    win.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android' }
    info.mockResolvedValue({ debuggable: false, domains: ['x.org'] })
    expect((await getShellInfo()).allowedDomains).toEqual([])
  })

  it('falls back to the strict defaults when the shell cannot answer', async () => {
    win.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android' }
    info.mockRejectedValue(new Error('not implemented'))
    expect(await getShellInfo()).toEqual({
      platform: 'android',
      debuggable: false,
      allowedDomains: [],
      unreachable: false,
      host: null,
    })
  })

  it('reports the unreachable fallback with the stored host', async () => {
    win.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android' }
    info.mockResolvedValue({ unreachable: true, host: ' Rumbo.Example.org ' })
    const result = await getShellInfo()
    expect(result.unreachable).toBe(true)
    expect(result.host).toBe('rumbo.example.org')
  })

  it('treats anything but a boolean true as reachable and ignores a non-string host', async () => {
    win.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android' }
    info.mockResolvedValue({ unreachable: 'true', host: 5 })
    expect(await getShellInfo()).toMatchObject({ unreachable: false, host: null })
  })
})

describe('nativeGet', () => {
  it('parses a JSON string body', async () => {
    httpGet.mockResolvedValue({ status: 200, data: '{"status":"ok"}' })
    expect(await nativeGet('https://x.org/api/health', 1000)).toEqual({ status: 200, data: { status: 'ok' } })
  })

  it('rejects after the timeout', async () => {
    httpGet.mockReturnValue(new Promise(() => undefined))
    await expect(nativeGet('https://x.org/api/health', 20)).rejects.toThrow('timeout')
  })
})
