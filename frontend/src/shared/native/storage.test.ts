import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PERSIST_ASKED_KEY, requestPersistentStorage } from './storage'

type Cap = { isNativePlatform: () => boolean }
const setNative = (native: boolean, host = 'rumbo.example.com') => {
  ;(window as unknown as { Capacitor?: Cap }).Capacitor = native ? { isNativePlatform: () => true } : undefined
  vi.spyOn(window, 'location', 'get').mockReturnValue({ hostname: host, protocol: 'https:', port: '' } as Location)
}
const setStorage = (persist: () => Promise<boolean>, persisted: () => Promise<boolean> = async () => false) => {
  Object.defineProperty(navigator, 'storage', { value: { persist, persisted }, configurable: true })
}

describe('requestPersistentStorage', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    ;(window as unknown as { Capacitor?: Cap }).Capacitor = undefined
  })

  it('never asks on the web', async () => {
    setNative(false)
    const persist = vi.fn(async () => true)
    setStorage(persist)
    expect(await requestPersistentStorage()).toBe('skipped')
    expect(persist).not.toHaveBeenCalled()
  })

  it('never asks on the bundled shell origin', async () => {
    setNative(true, 'localhost')
    const persist = vi.fn(async () => true)
    setStorage(persist)
    expect(await requestPersistentStorage()).toBe('skipped')
    expect(persist).not.toHaveBeenCalled()
  })

  it('asks once in the native app and logs the result locally', async () => {
    setNative(true)
    const persist = vi.fn(async () => true)
    setStorage(persist)
    expect(await requestPersistentStorage()).toBe('granted')
    expect(persist).toHaveBeenCalledTimes(1)
    expect(console.info).toHaveBeenCalledWith(expect.stringContaining('granted'))
    expect(localStorage.getItem(PERSIST_ASKED_KEY)).not.toBeNull()
  })

  it('does not ask again on the next start, also after a denial', async () => {
    setNative(true)
    const persist = vi.fn(async () => false)
    setStorage(persist)
    expect(await requestPersistentStorage()).toBe('denied')
    expect(await requestPersistentStorage()).toBe('skipped')
    expect(persist).toHaveBeenCalledTimes(1)
  })

  it('does not call persist() when storage is already persistent', async () => {
    setNative(true)
    const persist = vi.fn(async () => true)
    setStorage(persist, async () => true)
    expect(await requestPersistentStorage()).toBe('granted')
    expect(persist).not.toHaveBeenCalled()
  })

  it('does nothing without the storage API and never throws', async () => {
    setNative(true)
    Object.defineProperty(navigator, 'storage', { value: undefined, configurable: true })
    expect(await requestPersistentStorage()).toBe('skipped')
    setStorage(async () => {
      throw new Error('boom')
    })
    expect(await requestPersistentStorage()).toBe('skipped')
  })
})
