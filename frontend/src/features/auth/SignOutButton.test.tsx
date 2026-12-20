import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../shared/api/apiFetch'
import { db } from '../../shared/offline/db'
import * as api from './api'
import { SignOutButton } from './SignOutButton'

const syncNow = vi.hoisted(() => vi.fn(async () => 'ok'))
const dropNativePushLocal = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../../shared/native/pushNotifications', () => ({ dropNativePushLocal }))
vi.mock('../../shared/offline/instance', () => ({ syncEngine: { syncNow } }))

async function addPending(n: number) {
  for (let i = 0; i < n; i += 1) {
    await db.outbox.put({
      key: `trips:t${i}`,
      table: 'trips',
      id: `t${i}`,
      base_version: 1,
      deleted: false,
      data: {},
      rev: 1,
    })
  }
}

function setup() {
  const logout = vi.spyOn(api, 'logout').mockResolvedValue(undefined)
  const client = new QueryClient()
  client.setQueryData(api.meQuery.queryKey, { id: '1', email: 'a@b.c', display_name: '', home_currency: 'EUR', locale: 'en' as const, theme: 'system' as const })
  const onSignedOut = vi.fn()
  render(
    <QueryClientProvider client={client}>
      <SignOutButton onSignedOut={onSignedOut} />
    </QueryClientProvider>,
  )
  return { logout, client, onSignedOut }
}

beforeEach(async () => {
  syncNow.mockClear()
  syncNow.mockResolvedValue('ok')
  await db.clearAll()
})
afterEach(() => vi.restoreAllMocks())

describe('SignOutButton', () => {
  it('unregisters native push only after the session ended', async () => {
    const { logout, onSignedOut } = setup()
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(onSignedOut).toHaveBeenCalled())
    expect(dropNativePushLocal).toHaveBeenCalledOnce()
    expect(dropNativePushLocal.mock.invocationCallOrder[0]).toBeGreaterThan(logout.mock.invocationCallOrder[0])
  })

  it('forgets a pending login code so the next sign-in starts at the email form', async () => {
    sessionStorage.setItem('rumbo.login.codePending', String(Date.now()))
    const { onSignedOut } = setup()
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(onSignedOut).toHaveBeenCalled())
    expect(sessionStorage.getItem('rumbo.login.codePending')).toBeNull()
  })

  it('logs out directly, forgetting the session, when nothing is pending', async () => {
    const { logout, client, onSignedOut } = setup()
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(onSignedOut).toHaveBeenCalled())
    expect(logout).toHaveBeenCalled()
    expect(syncNow).toHaveBeenCalled()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(client.getQueryData(api.meQuery.queryKey)).toBeUndefined()
  })

  it('clears every cached query, not only the session, so the next user sees nothing stale', async () => {
    const { client, onSignedOut } = setup()
    client.setQueryData(['trips'], [{ id: 't1', title: 'Previous user trip' }])
    client.setQueryData(['trip', 't1', 'days'], [{ id: 'd1' }])
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(onSignedOut).toHaveBeenCalled())
    expect(client.getQueryCache().getAll()).toHaveLength(0)
    expect(client.getQueryData(['trips'])).toBeUndefined()
    expect(client.getQueryData(['trip', 't1', 'days'])).toBeUndefined()
  })

  it('syncs first, and signs out when the sync cleared the outbox', async () => {
    await addPending(2)
    syncNow.mockImplementation(async () => {
      await db.outbox.clear()
      return 'ok'
    })
    const { logout, onSignedOut } = setup()
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(onSignedOut).toHaveBeenCalled())
    expect(syncNow).toHaveBeenCalled()
    expect(logout).toHaveBeenCalled()
  })

  it('asks before discarding changes that are still unsynced', async () => {
    await addPending(3)
    const { logout } = setup()
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toHaveTextContent('3 changes not yet synced will be lost')
    expect(logout).not.toHaveBeenCalled()
  })

  it('cancel keeps the session and the data', async () => {
    await addPending(1)
    const { logout, client, onSignedOut } = setup()
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('1 change not yet synced')
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(logout).not.toHaveBeenCalled()
    expect(onSignedOut).not.toHaveBeenCalled()
    expect(client.getQueryData(api.meQuery.queryKey)).toBeDefined()
    expect(await db.outbox.count()).toBe(1)
  })

  it('confirming signs out anyway', async () => {
    await addPending(1)
    const { logout, onSignedOut } = setup()
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Sign out anyway' }))
    await waitFor(() => expect(onSignedOut).toHaveBeenCalled())
    expect(logout).toHaveBeenCalled()
  })

  it('does not wait for a sync while offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await addPending(1)
    setup()
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await screen.findByRole('alertdialog')
    expect(syncNow).not.toHaveBeenCalled()
  })

  it('shows an error and keeps the user signed in when logout fails', async () => {
    const { logout, client, onSignedOut } = setup()
    logout.mockRejectedValue(new Error('network down'))
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not sign out/i)
    expect(onSignedOut).not.toHaveBeenCalled()
    expect(client.getQueryData(api.meQuery.queryKey)).toBeDefined()
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeEnabled()
  })

  it('treats a 401 from logout as signed out: the session is already gone', async () => {
    const { logout, client, onSignedOut } = setup()
    logout.mockRejectedValue(new ApiError(401, { code: 'unauthorized', message: 'No session' }))
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(onSignedOut).toHaveBeenCalled())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(client.getQueryCache().getAll()).toHaveLength(0)
  })
})
