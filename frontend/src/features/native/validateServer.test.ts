import { beforeEach, describe, expect, it, vi } from 'vitest'

const info = vi.hoisted(() => ({
  value: { platform: 'android', debuggable: false, allowedDomains: [] as string[] } as {
    platform: 'ios' | 'android' | null
    debuggable: boolean
    allowedDomains: string[]
  },
}))
const get = vi.hoisted(() => vi.fn())

vi.mock('../../shared/native/shellInfo', () => ({
  getShellInfo: async () => info.value,
  nativeGet: get,
}))

import { validateServer } from './validateServer'

const healthy = { status: 200, data: { status: 'ok', database: 'ok' } }

beforeEach(() => {
  info.value = { platform: 'android', debuggable: false, allowedDomains: [] }
  get.mockReset()
  get.mockResolvedValue(healthy)
})

describe('validateServer', () => {
  it('accepts an https URL and probes /api/health', async () => {
    expect(await validateServer('https://rumbo.example.org')).toEqual({ ok: true, origin: 'https://rumbo.example.org' })
    expect(get).toHaveBeenCalledWith('https://rumbo.example.org/api/health', expect.any(Number))
  })

  it('adds https:// to a bare host and trims', async () => {
    expect(await validateServer('  Rumbo.Example.org ')).toEqual({ ok: true, origin: 'https://rumbo.example.org' })
    expect(await validateServer('rumbo.example.org:8443/')).toEqual({ ok: true, origin: 'https://rumbo.example.org:8443' })
  })

  it.each([
    ['', 'empty'],
    ['http://rumbo.example.org', 'insecure'],
    ['javascript:alert(1)', 'scheme'],
    ['ftp://rumbo.example.org', 'scheme'],
    ['https://user:pw@rumbo.example.org', 'credentials'],
    ['https://rumbo.example.org/app', 'path'],
    ['https://rumbo.example.org/?a=1', 'query'],
    ['https://rumbo.example.org#top', 'query'],
    ['https://rumbo.example.org\\@evil.com', 'invalid'],
    ['https://[::1]', 'invalid'],
    ['not a host', 'invalid'],
    ['//rumbo.example.org', 'invalid'],
    ['https:///path', 'invalid'],
    ['https://:443', 'invalid'],
    ['https://a%2Fb.com', 'invalid'],
    ['https://rumbo.example.org\u0007', 'invalid'],
    ['https://rumbo.example.org:0', 'invalid'],
    ['https://rumbo.example.org:99999', 'invalid'],
    ['https://good.com@evil.com', 'credentials'],
    ['https://good.com:pw@evil.com', 'credentials'],
    ['http://127.0.0.1:8000', 'insecure'],
  ])('rejects %j as %s without a request', async (input, error) => {
    expect(await validateServer(input)).toEqual({ ok: false, error })
    expect(get).not.toHaveBeenCalled()
  })

  it('allows http only to localhost and 10.0.2.2 in a debug build on Android', async () => {
    info.value = { platform: 'android', debuggable: true, allowedDomains: [] }
    expect(await validateServer('http://10.0.2.2:8000')).toEqual({ ok: true, origin: 'http://10.0.2.2:8000' })
    expect(await validateServer('http://localhost:8000')).toEqual({ ok: true, origin: 'http://localhost:8000' })
    expect(await validateServer('http://192.168.1.5')).toEqual({ ok: false, error: 'insecure' })
  })

  it('allows http only to localhost in an iOS debug build', async () => {
    info.value = { platform: 'ios', debuggable: true, allowedDomains: ['localhost'] }
    expect(await validateServer('http://localhost:8000')).toMatchObject({ ok: true })
    expect(await validateServer('http://10.0.2.2')).toEqual({ ok: false, error: 'insecure' })
  })

  it('rejects https://localhost without a port: it is the bundled origin', async () => {
    expect(await validateServer('https://localhost')).toEqual({ ok: false, error: 'invalid' })
  })

  it('rejects http to 127.0.0.1 and localhost.evil.com even in a debug build', async () => {
    info.value = { platform: 'android', debuggable: true, allowedDomains: [] }
    expect(await validateServer('http://127.0.0.1')).toEqual({ ok: false, error: 'insecure' })
    expect(await validateServer('http://localhost.evil.com')).toEqual({ ok: false, error: 'insecure' })
  })

  it('on iOS with no configured domains accepts no server', async () => {
    info.value = { platform: 'ios', debuggable: false, allowedDomains: [] }
    expect(await validateServer('https://rumbo.example.org')).toEqual({ ok: false, error: 'no_server_domains' })
    expect(get).not.toHaveBeenCalled()
  })

  it('reports an unreachable host', async () => {
    get.mockRejectedValue(new Error('timeout'))
    expect(await validateServer('https://down.example.org')).toEqual({ ok: false, error: 'unreachable' })
  })

  it('rejects a response that is not a Rumbo health body', async () => {
    get.mockResolvedValue({ status: 200, data: '<html>Welcome</html>' })
    expect(await validateServer('https://other.example.org')).toEqual({ ok: false, error: 'not_rumbo' })
    get.mockResolvedValue({ status: 200, data: { status: 'ok' } })
    expect(await validateServer('https://other.example.org')).toEqual({ ok: false, error: 'not_rumbo' })
    for (const status of [404, 500]) {
      get.mockResolvedValue({ status, data: { status: 'ok', database: 'ok' } })
      expect(await validateServer('https://other.example.org')).toEqual({ ok: false, error: 'not_rumbo' })
    }
  })

  it('says a degraded Rumbo server is unhealthy', async () => {
    get.mockResolvedValue({ status: 503, data: { status: 'degraded', database: 'unavailable' } })
    expect(await validateServer('https://rumbo.example.org')).toEqual({ ok: false, error: 'unhealthy' })
  })

  it('on iOS accepts only hosts from the allowed list, before any request', async () => {
    info.value = { platform: 'ios', debuggable: false, allowedDomains: ['rumbo.example.org', '*.trips.example.com'] }
    expect(await validateServer('https://evil.example.net')).toEqual({ ok: false, error: 'domain_not_allowed' })
    expect(get).not.toHaveBeenCalled()
    expect(await validateServer('rumbo.example.org')).toMatchObject({ ok: true })
    expect(await validateServer('anna.trips.example.com')).toMatchObject({ ok: true })
    expect(await validateServer('trips.example.com')).toEqual({ ok: false, error: 'domain_not_allowed' })
  })

  it.each(['eviltrips.example.com', 'trips.example.com', 'anna.trips.example.com.evil.net'])(
    'on iOS rejects %s against a *.trips.example.com entry, before any request',
    async (host) => {
      info.value = { platform: 'ios', debuggable: false, allowedDomains: ['*.trips.example.com'] }
      expect(await validateServer(host)).toEqual({ ok: false, error: 'domain_not_allowed' })
      expect(get).not.toHaveBeenCalled()
    },
  )

  it('on iOS matches the allowed list case-insensitively', async () => {
    info.value = { platform: 'ios', debuggable: false, allowedDomains: ['trips.example.com', '*.trips.example.com'] }
    expect(await validateServer('RUMBO.Trips.Example.com')).toMatchObject({ ok: true })
    expect(await validateServer('TRIPS.Example.com')).toMatchObject({ ok: true })
  })
})
