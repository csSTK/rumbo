import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Listener = (payload: never) => void
const listeners = new Map<string, Listener>()
const prefsStore = new Map<string, string>()
const removeHandle = vi.fn(async () => undefined)
const checkPermissions = vi.fn()
const requestPermissions = vi.fn()
const unregister = vi.fn(async () => undefined)
const register = vi.fn()
const registerNativeSubscription = vi.fn()
const removeNativeSubscription = vi.fn()
let native = true

vi.mock('@capacitor/push-notifications', () => ({
  PushNotifications: {
    checkPermissions,
    requestPermissions,
    register,
    unregister,
    addListener: async (name: string, cb: Listener) => {
      listeners.set(name, cb)
      return { remove: removeHandle }
    },
  },
}))
vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: async ({ key }: { key: string }) => ({ value: prefsStore.get(key) ?? null }),
    set: async ({ key, value }: { key: string; value: string }) => void prefsStore.set(key, value),
    remove: async ({ key }: { key: string }) => void prefsStore.delete(key),
  },
}))
vi.mock('../../features/notifications/api', () => ({ registerNativeSubscription, removeNativeSubscription }))
vi.mock('./platform', () => ({ isNative: () => native }))

const mod = await import('./pushNotifications')
const { ENABLED_KEY, TOKEN_KEY } = mod

/** register() answers with the token the way the plugin does: through the 'registration' listener. */
function tokenIs(value: string) {
  register.mockImplementation(async () => void listeners.get('registration')?.({ value } as never))
}

beforeEach(() => {
  native = true
  listeners.clear()
  prefsStore.clear()
  checkPermissions.mockResolvedValue({ receive: 'prompt' })
  requestPermissions.mockResolvedValue({ receive: 'granted' })
  registerNativeSubscription.mockResolvedValue({})
  removeNativeSubscription.mockResolvedValue(undefined)
  tokenIs('tok-1')
})
afterEach(() => vi.clearAllMocks())

describe('enableNativePush', () => {
  it('asks for the permission, registers after it is granted and posts the platform and token', async () => {
    await expect(mod.enableNativePush('android')).resolves.toBe('enabled')
    expect(requestPermissions).toHaveBeenCalledOnce()
    expect(requestPermissions.mock.invocationCallOrder[0]).toBeLessThan(register.mock.invocationCallOrder[0])
    expect(registerNativeSubscription).toHaveBeenCalledWith({ platform: 'android', token: 'tok-1' })
    expect(prefsStore.get(ENABLED_KEY)).toBe('1')
    expect(prefsStore.get(TOKEN_KEY)).toBe('tok-1')
    expect(removeHandle).toHaveBeenCalledTimes(2) // listeners are removed again
  })

  it('does not ask again when the permission is already granted', async () => {
    checkPermissions.mockResolvedValue({ receive: 'granted' })
    await mod.enableNativePush('ios')
    expect(requestPermissions).not.toHaveBeenCalled()
    expect(registerNativeSubscription).toHaveBeenCalledWith({ platform: 'ios', token: 'tok-1' })
  })

  it('posts nothing and does not register when the permission is denied', async () => {
    requestPermissions.mockResolvedValue({ receive: 'denied' })
    await expect(mod.enableNativePush('android')).resolves.toBe('denied')
    expect(register).not.toHaveBeenCalled()
    expect(registerNativeSubscription).not.toHaveBeenCalled()
    expect(prefsStore.size).toBe(0)
  })

  it('does not register when the permission is already blocked', async () => {
    checkPermissions.mockResolvedValue({ receive: 'denied' })
    await expect(mod.enableNativePush('android')).resolves.toBe('denied')
    expect(requestPermissions).not.toHaveBeenCalled()
    expect(register).not.toHaveBeenCalled()
  })

  it('fails and unregisters when the OS reports a registration error', async () => {
    register.mockImplementation(async () => void listeners.get('registrationError')?.({ error: 'SERVICE_NOT_AVAILABLE' } as never))
    await expect(mod.enableNativePush('android')).rejects.toThrow('SERVICE_NOT_AVAILABLE')
    expect(registerNativeSubscription).not.toHaveBeenCalled()
    expect(unregister).toHaveBeenCalled()
    expect(prefsStore.get(ENABLED_KEY)).toBeUndefined()
  })

  it('fails and keeps the switch off when the server rejects the token', async () => {
    registerNativeSubscription.mockRejectedValue(new Error('503'))
    await expect(mod.enableNativePush('android')).rejects.toThrow('503')
    expect(unregister).toHaveBeenCalled()
    expect(prefsStore.get(ENABLED_KEY)).toBeUndefined()
  })
})

describe('disableNativePush', () => {
  it('unregisters, deletes the token on the server and clears the flag', async () => {
    await mod.enableNativePush('android')
    await mod.disableNativePush()
    expect(removeNativeSubscription).toHaveBeenCalledWith('tok-1')
    expect(unregister).toHaveBeenCalled()
    expect(prefsStore.size).toBe(0)
  })

  it('keeps the switch on when the DELETE fails', async () => {
    await mod.enableNativePush('android')
    removeNativeSubscription.mockRejectedValue(new Error('offline'))
    await expect(mod.disableNativePush()).rejects.toThrow('offline')
    expect(prefsStore.get(ENABLED_KEY)).toBe('1')
  })
})

describe('resumeNativePush', () => {
  it('posts a new token on a later launch while the switch is on', async () => {
    await mod.enableNativePush('android')
    registerNativeSubscription.mockClear()
    tokenIs('tok-2')
    checkPermissions.mockResolvedValue({ receive: 'granted' })
    await mod.resumeNativePush('android')
    expect(registerNativeSubscription).toHaveBeenCalledWith({ platform: 'android', token: 'tok-2' })
    expect(removeNativeSubscription).toHaveBeenCalledWith('tok-1') // the rotated token is dropped
    expect(prefsStore.get(TOKEN_KEY)).toBe('tok-2')
  })

  it('does nothing while the switch is off', async () => {
    checkPermissions.mockResolvedValue({ receive: 'granted' })
    await mod.resumeNativePush('android')
    expect(register).not.toHaveBeenCalled()
  })

  it('does nothing when the permission was revoked, and never throws', async () => {
    prefsStore.set(ENABLED_KEY, '1')
    checkPermissions.mockResolvedValue({ receive: 'denied' })
    await expect(mod.resumeNativePush('android')).resolves.toBeUndefined()
    expect(register).not.toHaveBeenCalled()
    checkPermissions.mockResolvedValue({ receive: 'granted' })
    registerNativeSubscription.mockRejectedValue(new Error('offline'))
    await expect(mod.resumeNativePush('android')).resolves.toBeUndefined()
  })

  it('does nothing in the browser', async () => {
    native = false
    await mod.resumeNativePush('android')
    expect(checkPermissions).not.toHaveBeenCalled()
  })
})

describe('sign-out and session loss', () => {
  it('sign-out deletes the token, unregisters and clears the flag even when the DELETE fails', async () => {
    await mod.enableNativePush('android')
    removeNativeSubscription.mockRejectedValue(new Error('offline'))
    await mod.signOutNativePush()
    expect(removeNativeSubscription).toHaveBeenCalledWith('tok-1')
    expect(unregister).toHaveBeenCalled()
    expect(prefsStore.size).toBe(0)
  })

  it('sign-out stops waiting for a DELETE that never answers', async () => {
    await mod.enableNativePush('android')
    removeNativeSubscription.mockReturnValue(new Promise(() => undefined))
    vi.useFakeTimers()
    try {
      const done = mod.signOutNativePush()
      await vi.advanceTimersByTimeAsync(mod.SIGN_OUT_TIMEOUT_MS)
      await done
    } finally {
      vi.useRealTimers()
    }
    expect(unregister).toHaveBeenCalled()
    expect(prefsStore.size).toBe(0)
  })

  it('a lost session unregisters and clears the flag without any request', async () => {
    await mod.enableNativePush('android')
    removeNativeSubscription.mockClear()
    await mod.dropNativePushLocal()
    expect(removeNativeSubscription).not.toHaveBeenCalled()
    expect(unregister).toHaveBeenCalled()
    expect(prefsStore.size).toBe(0)
  })

  it('both are no-ops in the browser', async () => {
    native = false
    await mod.signOutNativePush()
    await mod.dropNativePushLocal()
    expect(unregister).not.toHaveBeenCalled()
  })
})
