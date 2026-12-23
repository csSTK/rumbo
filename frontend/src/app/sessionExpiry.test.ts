import { QueryClient } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { meQuery } from '../features/auth/api'
import { ApiError, apiFetch } from '../shared/api/apiFetch'
import { db } from '../shared/offline/db'
import { enqueueChange } from '../shared/offline/outbox'
import { StaleStoreError, USER_KEY } from '../shared/offline/userKey'
import { installSessionExpiry } from './sessionExpiry'

const wipeLocalData = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../shared/offline/wipe', () => ({
  wipeLocalData,
  whenWiped: async () => wipeLocalData.mock.results.at(-1)?.value,
}))

function setup(path = '/trips/t1') {
  const client = new QueryClient()
  const navigate = vi.fn()
  const leave = vi.fn()
  window.history.replaceState({}, '', path)
  const uninstall = installSessionExpiry(client, navigate, leave)
  return { client, navigate, leave, uninstall }
}

const unauthorized = () => Response.json({ code: 'unauthorized', message: 'No session' }, { status: 401 })

beforeEach(() => wipeLocalData.mockClear())
afterEach(() => vi.unstubAllGlobals())

describe('session expiry', () => {
  it('a write refused because another tab signed out or switched users reloads into sign-in without wiping', async () => {
    const { leave, uninstall } = setup()
    db.owner = 'u1'
    await db.setMeta(USER_KEY, 'u2')
    await expect(enqueueChange(db, 'trips', 't', { title: 'x' })).rejects.toBeInstanceOf(StaleStoreError)
    await expect(enqueueChange(db, 'trips', 't', { title: 'y' })).rejects.toBeInstanceOf(StaleStoreError)
    expect(leave).toHaveBeenCalledTimes(1)
    expect(wipeLocalData).not.toHaveBeenCalled()
    uninstall()
    db.owner = undefined
  })

  it('a 401 from an ordinary API call wipes local data and goes to sign-in once /auth/me confirms it', async () => {
    const { client, navigate, uninstall } = setup()
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url === '/api/auth/me' ? unauthorized() : unauthorized())))
    await expect(apiFetch('/trips')).rejects.toBeInstanceOf(ApiError)
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: '/login' }))
    expect(wipeLocalData).toHaveBeenCalled()
    expect(client.getQueryState(meQuery.queryKey)?.error).toBeInstanceOf(ApiError)
    uninstall()
  })

  it('several 401s at once check the session only once', async () => {
    const { navigate, uninstall } = setup()
    const fn = vi.fn(async (_url: string) => unauthorized())
    vi.stubGlobal('fetch', fn)
    await Promise.all([apiFetch('/a').catch(() => 0), apiFetch('/b').catch(() => 0), apiFetch('/c').catch(() => 0)])
    await vi.waitFor(() => expect(navigate).toHaveBeenCalled())
    expect(fn.mock.calls.filter(([url]) => url === '/api/auth/me')).toHaveLength(1)
    expect(navigate).toHaveBeenCalledTimes(1)
    uninstall()
  })

  it('does not sign out when /auth/me says the session is still fine', async () => {
    const { navigate, uninstall } = setup()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url === '/api/auth/me' ? Response.json({ id: '1', email: 'a@b.c', display_name: null }) : unauthorized(),
      ),
    )
    await apiFetch('/trips').catch(() => 0)
    await new Promise((r) => setTimeout(r, 20))
    expect(navigate).not.toHaveBeenCalled()
    expect(wipeLocalData).not.toHaveBeenCalled()
    uninstall()
  })

  it('does not loop: /auth/* calls and the login page never trigger it', async () => {
    const { navigate, uninstall } = setup('/login')
    const fn = vi.fn(async () => unauthorized())
    vi.stubGlobal('fetch', fn)
    await apiFetch('/trips').catch(() => 0)
    await new Promise((r) => setTimeout(r, 20))
    expect(fn).toHaveBeenCalledTimes(1)
    expect(navigate).not.toHaveBeenCalled()
    uninstall()

    const second = setup('/trips/t1')
    fn.mockClear()
    await apiFetch('/auth/me').catch(() => 0)
    await apiFetch('/auth/link', { method: 'POST' }).catch(() => 0)
    await new Promise((r) => setTimeout(r, 20))
    expect(fn).toHaveBeenCalledTimes(2)
    expect(second.navigate).not.toHaveBeenCalled()
    second.uninstall()
  })

  it('a 401 from the public share endpoints is not a session loss', async () => {
    const { navigate, uninstall } = setup('/shared/abc')
    const fn = vi.fn(async () => unauthorized())
    vi.stubGlobal('fetch', fn)
    await apiFetch('/shared/abc').catch(() => 0)
    await apiFetch('/shared/abc/copy', { method: 'POST' }).catch(() => 0)
    await new Promise((r) => setTimeout(r, 20))
    expect(fn).toHaveBeenCalledTimes(2)
    expect(navigate).not.toHaveBeenCalled()
    uninstall()
  })
})
