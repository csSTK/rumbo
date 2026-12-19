import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SIGN_OUT_TIMEOUT_MS } from '../../shared/native/pushNotifications'
import * as api from './api'
import { SignOutButton } from './SignOutButton'

const removeNativeSubscription = vi.hoisted(() => vi.fn(() => new Promise<void>(() => undefined)))
vi.mock('../notifications/api', async (orig) => ({ ...(await orig<object>()), removeNativeSubscription }))
vi.mock('../../shared/native/platform', () => ({ isNative: () => true, nativePlatform: () => 'android' }))
vi.mock('@capacitor/preferences', () => ({
  Preferences: { get: async () => ({ value: 'tok-1' }), set: async () => undefined, remove: async () => undefined },
}))
vi.mock('@capacitor/push-notifications', () => ({ PushNotifications: { unregister: async () => undefined } }))
vi.mock('../../shared/offline/instance', () => ({ syncEngine: { syncNow: async () => 'ok' } }))

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('SignOutButton with a hanging native push DELETE', () => {
  it('still logs out once the bound has passed', async () => {
    const logout = vi.spyOn(api, 'logout').mockResolvedValue(undefined)
    const onSignedOut = vi.fn()
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SignOutButton onSignedOut={onSignedOut} />
      </QueryClientProvider>,
    )
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    vi.useFakeTimers({ shouldAdvanceTime: true })
    await user.click(screen.getByRole('button', { name: 'Sign out' }))
    await vi.waitFor(() => expect(removeNativeSubscription).toHaveBeenCalled())
    expect(logout).not.toHaveBeenCalled()
    await act(() => vi.advanceTimersByTimeAsync(SIGN_OUT_TIMEOUT_MS))
    await vi.waitFor(() => expect(logout).toHaveBeenCalled())
    expect(onSignedOut).toHaveBeenCalled()
  })
})
