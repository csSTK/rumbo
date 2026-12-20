import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LOCAL_CLEAR_TIMEOUT_MS } from '../../shared/native/pushNotifications'
import { ApiError } from '../../shared/api/apiFetch'
import * as api from './api'
import { SignOutButton } from './SignOutButton'

// The real native push module on a native platform: only the Capacitor plugins and the notifications API are faked.
const removeNativeSubscription = vi.hoisted(() => vi.fn(async () => undefined))
const prefsRemove = vi.hoisted(() => vi.fn(async () => undefined))
const unregister = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../notifications/api', async (orig) => ({ ...(await orig<object>()), removeNativeSubscription }))
vi.mock('../../shared/native/platform', () => ({ isNative: () => true, nativePlatform: () => 'android' }))
vi.mock('@capacitor/preferences', () => ({
  Preferences: { get: async () => ({ value: 'tok-1' }), set: async () => undefined, remove: prefsRemove },
}))
vi.mock('@capacitor/push-notifications', () => ({ PushNotifications: { unregister } }))
vi.mock('../../shared/offline/instance', () => ({ syncEngine: { syncNow: async () => 'ok' } }))

function setup() {
  const onSignedOut = vi.fn()
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SignOutButton onSignedOut={onSignedOut} />
    </QueryClientProvider>,
  )
  return { onSignedOut }
}

beforeEach(() => vi.clearAllMocks())
afterEach(() => vi.restoreAllMocks())

describe('SignOutButton native push', () => {
  it('keeps the device token, the server row and the switch when logout fails', async () => {
    vi.spyOn(api, 'logout').mockRejectedValue(new ApiError(500, { code: 'server_error', message: 'x' }))
    const { onSignedOut } = setup()
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(removeNativeSubscription).not.toHaveBeenCalled()
    expect(prefsRemove).not.toHaveBeenCalled()
    expect(unregister).not.toHaveBeenCalled()
    expect(onSignedOut).not.toHaveBeenCalled()
  })

  it('unregisters this device locally after a successful logout, with no request that could hang', async () => {
    const logout = vi.spyOn(api, 'logout').mockResolvedValue(undefined)
    const { onSignedOut } = setup()
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(onSignedOut).toHaveBeenCalled())
    expect(logout).toHaveBeenCalledOnce()
    expect(unregister).toHaveBeenCalled()
    expect(prefsRemove).toHaveBeenCalledWith({ key: 'rumbo.push.enabled' })
    expect(prefsRemove).toHaveBeenCalledWith({ key: 'rumbo.push.token' })
    expect(removeNativeSubscription).not.toHaveBeenCalled()
  })

  it('also clears this device when the session is already gone (401)', async () => {
    vi.spyOn(api, 'logout').mockRejectedValue(new ApiError(401, { code: 'unauthorized', message: 'x' }))
    const { onSignedOut } = setup()
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(onSignedOut).toHaveBeenCalled())
    expect(unregister).toHaveBeenCalled()
    expect(prefsRemove).toHaveBeenCalledWith({ key: 'rumbo.push.enabled' })
  })

  it('still finishes signing out when the OS plugin never answers', async () => {
    unregister.mockReturnValue(new Promise(() => undefined))
    vi.spyOn(api, 'logout').mockResolvedValue(undefined)
    const { onSignedOut } = setup()
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      await user.click(screen.getByRole('button', { name: 'Sign out' }))
      await vi.waitFor(() => expect(unregister).toHaveBeenCalled())
      expect(onSignedOut).not.toHaveBeenCalled()
      await act(() => vi.advanceTimersByTimeAsync(LOCAL_CLEAR_TIMEOUT_MS))
      await vi.waitFor(() => expect(onSignedOut).toHaveBeenCalled())
      expect(prefsRemove).toHaveBeenCalledWith({ key: 'rumbo.push.enabled' })
      expect(prefsRemove).toHaveBeenCalledWith({ key: 'rumbo.push.token' })
    } finally {
      vi.useRealTimers()
      unregister.mockResolvedValue(undefined)
    }
  })
})
