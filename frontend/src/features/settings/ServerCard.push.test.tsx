import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LOCAL_CLEAR_TIMEOUT_MS } from '../../shared/native/pushNotifications'
import { renderWithI18n } from '../../test/renderWithI18n'

const clearServerUrl = vi.hoisted(() => vi.fn(async () => undefined))
const prefsRemove = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../../shared/native/serverUrl', () => ({ clearServerUrl }))
vi.mock('../../shared/native/platform', () => ({ isNative: () => true, nativePlatform: () => 'android' }))
vi.mock('@capacitor/preferences', () => ({
  Preferences: { get: async () => ({ value: 'tok-1' }), set: async () => undefined, remove: prefsRemove },
}))
vi.mock('@capacitor/push-notifications', () => ({ PushNotifications: { unregister: () => new Promise(() => undefined) } }))
vi.mock('../../shared/offline/wipe', () => ({ wipeLocalData: async () => undefined }))
vi.mock('../../shared/offline/instance', () => ({ syncEngine: { syncNow: async () => undefined } }))

import { ServerCard } from './ServerCard'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('ServerCard with an OS plugin that never answers', () => {
  it('still changes the server once the bound has passed, and not before the cleanup was tried', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })))
    await renderWithI18n(
      <QueryClientProvider client={new QueryClient()}>
        <ServerCard />
      </QueryClientProvider>,
    )
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    vi.useFakeTimers({ shouldAdvanceTime: true })
    await user.click(screen.getByRole('button', { name: 'Change server' }))
    await user.click(await screen.findByRole('button', { name: 'Sign out and change' }))
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled())
    expect(clearServerUrl).not.toHaveBeenCalled()
    await act(() => vi.advanceTimersByTimeAsync(LOCAL_CLEAR_TIMEOUT_MS))
    await vi.waitFor(() => expect(clearServerUrl).toHaveBeenCalledTimes(1))
    // The flag is gone before the WebView restarts, so the next server does not inherit "push on".
    expect(prefsRemove).toHaveBeenCalledWith({ key: 'rumbo.push.enabled' })
    expect(prefsRemove).toHaveBeenCalledWith({ key: 'rumbo.push.token' })
  })
})
