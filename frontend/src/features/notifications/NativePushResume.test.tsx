import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CurrentUser } from '../auth/api'
import { meQuery } from '../auth/api'
import { NativePushResume } from './NativePushResume'

const { resumeNativePush, platform } = vi.hoisted(() => ({
  resumeNativePush: vi.fn(async () => undefined),
  platform: { value: 'android' as 'android' | 'ios' | null },
}))
vi.mock('../../shared/native/pushNotifications', () => ({ resumeNativePush }))
vi.mock('../../shared/native/platform', () => ({ nativePlatform: () => platform.value }))

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('../../shared/api/apiFetch', async (orig) => ({
  ...(await orig<typeof import('../../shared/api/apiFetch')>()),
  apiFetch,
}))

const user = (id: string) => ({ id, email: `${id}@example.com` }) as unknown as CurrentUser

function mount(client: QueryClient) {
  return render(
    <QueryClientProvider client={client}>
      <NativePushResume />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  resumeNativePush.mockClear()
  apiFetch.mockReset()
  platform.value = 'android'
})

describe('NativePushResume', () => {
  it('registers once with the platform when a user is in the session cache', () => {
    const client = new QueryClient()
    client.setQueryData(meQuery.queryKey, user('u1'))
    const { rerender } = mount(client)
    expect(resumeNativePush).toHaveBeenCalledExactlyOnceWith('android')
    rerender(
      <QueryClientProvider client={client}>
        <NativePushResume />
      </QueryClientProvider>,
    )
    expect(resumeNativePush).toHaveBeenCalledOnce()
  })

  it('does nothing while signed out, and never fetches the session itself', () => {
    mount(new QueryClient())
    expect(resumeNativePush).not.toHaveBeenCalled()
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it('does nothing outside the native app', () => {
    platform.value = null
    const client = new QueryClient()
    client.setQueryData(meQuery.queryKey, user('u1'))
    mount(client)
    expect(resumeNativePush).not.toHaveBeenCalled()
  })

  it('waits for a guarded route to load the session, then registers once', async () => {
    const client = new QueryClient()
    mount(client)
    expect(resumeNativePush).not.toHaveBeenCalled()
    await act(async () => {
      client.setQueryData(meQuery.queryKey, user('u1'))
    })
    await waitFor(() => expect(resumeNativePush).toHaveBeenCalledExactlyOnceWith('android'))
  })

  it('registers again for a different user after a sign-in switch', async () => {
    const client = new QueryClient()
    client.setQueryData(meQuery.queryKey, user('u1'))
    mount(client)
    await act(async () => {
      client.setQueryData(meQuery.queryKey, user('u2'))
    })
    await waitFor(() => expect(resumeNativePush).toHaveBeenCalledTimes(2))
  })
})
