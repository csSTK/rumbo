import { afterEach, describe, expect, it, vi } from 'vitest'
import { isNative, isShellOrigin } from './platform'

type Win = { Capacitor?: { isNativePlatform: () => boolean } }
const win = window as unknown as Win

function mockCapacitor(native: boolean) {
  win.Capacitor = { isNativePlatform: () => native }
}

function at(protocol: string, hostname: string, port = '') {
  vi.spyOn(window, 'location', 'get').mockReturnValue({ protocol, hostname, port } as Location)
}

afterEach(() => {
  delete win.Capacitor
  vi.restoreAllMocks()
})

describe('isNative', () => {
  it('is false in jsdom and browsers without Capacitor', () => {
    expect(isNative()).toBe(false)
  })

  it('is false when Capacitor reports the web platform', () => {
    mockCapacitor(false)
    expect(isNative()).toBe(false)
  })

  it('is true with a mocked native Capacitor', () => {
    mockCapacitor(true)
    expect(isNative()).toBe(true)
  })
})

describe('isShellOrigin', () => {
  it('is false in a browser, even on localhost', () => {
    expect(window.location.hostname).toBe('localhost')
    expect(isShellOrigin()).toBe(false)
  })

  it('is true on the bundled Android origin https://localhost', () => {
    mockCapacitor(true)
    at('https:', 'localhost')
    expect(isShellOrigin()).toBe(true)
  })

  it('is true on the bundled iOS origin capacitor://localhost', () => {
    mockCapacitor(true)
    at('capacitor:', 'localhost')
    expect(isShellOrigin()).toBe(true)
  })

  it('is false on a debug server at http://localhost:8080 inside the app', () => {
    mockCapacitor(true)
    at('http:', 'localhost', '8080')
    expect(isShellOrigin()).toBe(false)
  })
})
