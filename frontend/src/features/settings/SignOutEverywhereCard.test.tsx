import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { renderWithI18n } from '../../test/renderWithI18n'
import * as api from '../auth/api'
import { SignOutEverywhereCard } from './SignOutEverywhereCard'

const syncNow = vi.hoisted(() => vi.fn(async () => 'ok'))
vi.mock('../../shared/offline/instance', () => ({ syncEngine: { syncNow } }))

async function setup(language: 'en' | 'de' = 'en') {
  const logoutAll = vi.spyOn(api, 'logoutAll').mockResolvedValue(undefined)
  const client = new QueryClient()
  client.setQueryData(['trips'], [{ id: 't1' }])
  const onSignedOut = vi.fn()
  await renderWithI18n(
    <QueryClientProvider client={client}>
      <SignOutEverywhereCard onSignedOut={onSignedOut} />
    </QueryClientProvider>,
    { language },
  )
  return { logoutAll, client, onSignedOut }
}

beforeEach(async () => {
  syncNow.mockClear()
  await db.clearAll()
})
afterEach(() => vi.restoreAllMocks())

describe('SignOutEverywhereCard', () => {
  it('asks for confirmation before ending all sessions', async () => {
    const { logoutAll } = await setup()
    await userEvent.click(screen.getByRole('button', { name: 'Sign out on all devices' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toHaveTextContent(/every device, including this one/i)
    expect(logoutAll).not.toHaveBeenCalled()
  })

  it('cancel keeps the session', async () => {
    const { logoutAll, onSignedOut } = await setup()
    await userEvent.click(screen.getByRole('button', { name: 'Sign out on all devices' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(logoutAll).not.toHaveBeenCalled()
    expect(onSignedOut).not.toHaveBeenCalled()
  })

  it('confirming ends all sessions, forgets cached data and leaves like a sign-out', async () => {
    const { logoutAll, client, onSignedOut } = await setup()
    await userEvent.click(screen.getByRole('button', { name: 'Sign out on all devices' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Sign out everywhere' }))
    await waitFor(() => expect(onSignedOut).toHaveBeenCalled())
    expect(logoutAll).toHaveBeenCalledTimes(1)
    expect(client.getQueryCache().getAll()).toHaveLength(0)
  })

  it('syncs first and warns about changes that are still unsynced', async () => {
    await db.outbox.put({ key: 'trips:t1', table: 'trips', id: 't1', base_version: 1, deleted: false, data: {}, rev: 1 })
    await setup()
    await userEvent.click(screen.getByRole('button', { name: 'Sign out on all devices' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(syncNow).toHaveBeenCalled()
    expect(dialog).toHaveTextContent('1 change not yet synced will be lost')
  })

  it('shows an error and keeps the user signed in when it fails', async () => {
    const { logoutAll, onSignedOut, client } = await setup()
    logoutAll.mockRejectedValue(new Error('network down'))
    await userEvent.click(screen.getByRole('button', { name: 'Sign out on all devices' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Sign out everywhere' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not sign you out/i)
    expect(onSignedOut).not.toHaveBeenCalled()
    expect(client.getQueryData(['trips'])).toBeDefined()
  })

  it('is disabled while offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await setup()
    expect(screen.getByRole('button', { name: 'Sign out on all devices' })).toBeDisabled()
  })

  it('is translated (de)', async () => {
    await setup('de')
    await userEvent.click(screen.getByRole('button', { name: 'Auf allen Geräten abmelden' }))
    expect(await screen.findByRole('button', { name: 'Überall abmelden' })).toBeInTheDocument()
  })
})
