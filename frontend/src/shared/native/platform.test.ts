import { afterEach, describe, expect, it } from 'vitest'
import { isNative, isShellOrigin } from './platform'

type Win = { Capacitor?: { isNativePlatform: () => boolean } }
const win = window as unknown as Win

function mockCapacitor(native: boolean) {
  win.Capacitor = { isNativePlatform: () => native }
}

afterEach(() => {
  delete win.Capacitor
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

  it('is true on the bundled local origin inside the app', () => {
    mockCapacitor(true)
    expect(isShellOrigin()).toBe(true)
  })
})
