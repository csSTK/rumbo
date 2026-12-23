import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { meQuery } from '../../features/auth/api'
import { ApiError } from '../api/apiFetch'
import { db } from './db'
import { syncEngine } from './instance'
import { SyncRunner } from './SyncRunner'
import { whenWiped } from './wipe'

const calls: string[] = []
const clearTiles = vi.fn(async () => undefined)
const abortTiles = vi.fn(async () => undefined)
vi.mock('../../features/map/offlineTiles', () => ({
  clearOfflineTiles: () => clearTiles(),
  abortTileDownloads: () => abortTiles(),
}))
const clearThumbs = vi.fn(async () => undefined)
vi.mock('./photoThumbs', () => ({ clearPhotoThumbs: () => clearThumbs() }))
const startBackground = vi.hoisted(() => vi.fn(async (_deps: unknown) => async () => void 0))
vi.mock('../native/backgroundSync', () => ({ startBackgroundSync: startBackground }))
vi.mock('./instance', () => ({
  syncEngine: {
    start: vi.fn(() => void calls.push('start')),
    stop: vi.fn(async () => void calls.push('stop')),
  },
}))

const user = (id: string) => ({ id, email: `${id}@x.io`, display_name: '', home_currency: 'EUR', locale: 'en' as const, theme: 'system' as const })

function mount(client: QueryClient) {
  return render(
    <QueryClientProvider client={client}>
      <SyncRunner />
    </QueryClientProvider>,
  )
}

async function seed(userId: string) {
  await db.setMeta('userId', userId)
  await db.trips.put({ id: 't', version: 1 })
  await db.outbox.put({
    key: 'trips:t',
    table: 'trips',
    id: 't',
    base_version: 1,
    deleted: false,
    data: {},
    rev: 1,
  })
}

beforeEach(async () => {
  startBackground.mockClear()
  calls.length = 0
  clearTiles.mockClear()
  clearThumbs.mockClear()
  abortTiles.mockReset()
  abortTiles.mockResolvedValue(undefined)
  await db.clearAll()
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ code: 'unauthorized', message: 'x' }, { status: 401 })))
})
afterEach(() => vi.unstubAllGlobals())

describe('SyncRunner', () => {
  it('registers background sync while a user is signed in and stops it on sign-out', async () => {
    const stopBackground = vi.fn(async () => undefined)
    startBackground.mockResolvedValueOnce(stopBackground)
    await seed('u1')
    const client = new QueryClient()
    client.setQueryData(meQuery.queryKey, user('u1'))
    mount(client)
    await vi.waitFor(() => expect(startBackground).toHaveBeenCalledTimes(1))
    const deps = startBackground.mock.calls[0][0] as { isSignedIn: () => boolean }
    expect(deps.isSignedIn()).toBe(true)
    act(() => void client.removeQueries({ queryKey: meQuery.queryKey }))
    await vi.waitFor(() => expect(stopBackground).toHaveBeenCalled())
    expect(deps.isSignedIn()).toBe(false)
  })

  it('registers background sync only after a pending wipe and the engine stop finished', async () => {
    await seed('old')
    let release: () => void = () => undefined
    vi.mocked(syncEngine.stop).mockImplementationOnce(() => new Promise<void>((resolve) => void (release = resolve)))
    const client = new QueryClient()
    client.setQueryData(meQuery.queryKey, user('new'))
    mount(client)
    await vi.waitFor(() => expect(syncEngine.stop).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 20))
    expect(startBackground).not.toHaveBeenCalled()
    release()
    await vi.waitFor(() => expect(startBackground).toHaveBeenCalledTimes(1))
    expect(calls.indexOf('start')).toBeGreaterThan(-1)
  })

  it('registers no background sync while signed out', async () => {
    mount(new QueryClient())
    await new Promise((r) => setTimeout(r, 20))
    expect(startBackground).not.toHaveBeenCalled()
  })

  it('wipes data (outbox included) of another user before starting', async () => {
    await seed('old')
    const client = new QueryClient()
    client.setQueryData(meQuery.queryKey, user('new'))
    mount(client)
    await vi.waitFor(() => expect(calls).toContain('start'))
    expect(await db.trips.count()).toBe(0)
    expect(await db.outbox.count()).toBe(0)
    expect(await db.getMeta('userId')).toBe('new')
    expect(clearTiles).toHaveBeenCalled()
  })

  it('clears the offline map tiles on sign-out', async () => {
    await seed('u1')
    const client = new QueryClient()
    client.setQueryData(meQuery.queryKey, user('u1'))
    mount(client)
    await vi.waitFor(() => expect(calls).toContain('start'))
    expect(clearTiles).not.toHaveBeenCalled()
    act(() => void client.removeQueries({ queryKey: meQuery.queryKey }))
    await vi.waitFor(() => expect(clearTiles).toHaveBeenCalled())
  })

  it('wipes stored tickets on sign-out and on a user change', async () => {
    const put = async () => {
      // The ticket's trip is on the device and marked offline, so the tickets are legitimate until the wipe.
      await db.trips.put({ id: 't', version: 1, deleted_at: null })
      await db.memberships.put({ trip_id: 't', role: 'owner' })
      await db.bookings.put({ id: 'b', version: 1, deleted_at: null, trip_id: 't', has_attachment: true })
      await db.attachments.put({ booking_id: 'b', trip_id: 't', version: 1, type: 'image/png', size: 3 })
      await db.attachment_files.put({ booking_id: 'b', data: new ArrayBuffer(3) })
      await db.offline_trips.put({ trip_id: 't' })
    }
    await seed('u1')
    await put()
    const client = new QueryClient()
    client.setQueryData(meQuery.queryKey, user('u1'))
    mount(client)
    await vi.waitFor(() => expect(calls).toContain('start'))
    expect(await db.attachments.count()).toBe(1)
    act(() => void client.removeQueries({ queryKey: meQuery.queryKey }))
    await vi.waitFor(async () => expect(await db.attachment_files.count()).toBe(0))
    expect(await db.attachments.count()).toBe(0)
    expect(await db.offline_trips.count()).toBe(0)

    await seed('old')
    await put()
    const other = new QueryClient()
    other.setQueryData(meQuery.queryKey, user('new'))
    mount(other)
    await vi.waitFor(async () => expect(await db.getMeta('userId')).toBe('new'))
    expect(await db.attachment_files.count()).toBe(0)
  })

  it('aborts running tile downloads on sign-out before wiping the tiles', async () => {
    await seed('u1')
    const order: string[] = []
    abortTiles.mockImplementation(async () => void order.push('abort'))
    clearTiles.mockImplementation(async () => void order.push('clear'))
    const client = new QueryClient()
    client.setQueryData(meQuery.queryKey, user('u1'))
    mount(client)
    await vi.waitFor(() => expect(calls).toContain('start'))
    expect(abortTiles).not.toHaveBeenCalled()
    act(() => void client.removeQueries({ queryKey: meQuery.queryKey }))
    await vi.waitFor(() => expect(clearTiles).toHaveBeenCalled())
    expect(order).toEqual(['abort', 'clear'])
  })

  it('aborts running tile downloads before wiping them on a user change', async () => {
    await seed('old')
    const order: string[] = []
    abortTiles.mockImplementation(async () => void order.push('abort'))
    clearTiles.mockImplementation(async () => void order.push('clear'))
    const client = new QueryClient()
    client.setQueryData(meQuery.queryKey, user('new'))
    mount(client)
    await vi.waitFor(() => expect(calls).toContain('start'))
    expect(order).toEqual(['abort', 'clear'])
  })

  it('clears cached photo thumbnails when a different user signs in', async () => {
    await seed('old')
    const client = new QueryClient()
    client.setQueryData(meQuery.queryKey, user('new'))
    mount(client)
    await vi.waitFor(() => expect(calls).toContain('start'))
    expect(clearThumbs).toHaveBeenCalled()
  })

  it('keeps the data of the same user', async () => {
    await seed('same')
    const client = new QueryClient()
    client.setQueryData(meQuery.queryKey, user('same'))
    mount(client)
    await vi.waitFor(() => expect(calls).toContain('start'))
    expect(await db.trips.count()).toBe(1)
    expect(await db.outbox.count()).toBe(1)
  })

  it('stops the engine, then clears everything on sign-out', async () => {
    await seed('same')
    const client = new QueryClient()
    client.setQueryData(meQuery.queryKey, user('same'))
    mount(client)
    await vi.waitFor(() => expect(calls).toContain('start'))
    await act(async () => {
      client.removeQueries({ queryKey: meQuery.queryKey })
    })
    await vi.waitFor(async () => expect(await db.trips.count()).toBe(0))
    expect(await db.outbox.count()).toBe(0)
    expect(calls.lastIndexOf('stop')).toBeGreaterThan(calls.lastIndexOf('start'))
  })

  it('looks for the session again when the app comes online after an offline start', async () => {
    const client = new QueryClient()
    mount(client)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(user('late'))))
    act(() => void window.dispatchEvent(new Event('online')))
    await vi.waitFor(() => expect(calls).toContain('start'))
    expect(await db.getMeta('userId')).toBe('late')
  })

  it('clears cached queries on sign-out', async () => {
    await seed('same')
    const client = new QueryClient()
    client.setQueryData(meQuery.queryKey, user('same'))
    client.setQueryData(['trips'], [{ id: 't' }])
    mount(client)
    await vi.waitFor(() => expect(calls).toContain('start'))
    await act(async () => {
      client.removeQueries({ queryKey: meQuery.queryKey })
    })
    await vi.waitFor(() => expect(client.getQueryData(['trips'])).toBeUndefined())
  })

  it('keeps queries that loaded before the first start (nothing stored, nothing stale)', async () => {
    const client = new QueryClient()
    client.setQueryData(meQuery.queryKey, user('first'))
    client.setQueryData(['ai-settings'], { providers: [] })
    mount(client)
    await vi.waitFor(() => expect(calls).toContain('start'))
    expect(await db.getMeta('userId')).toBe('first')
    expect(client.getQueryData(['ai-settings'])).toEqual({ providers: [] })
  })

  it('keeps queries when a different user was stored by an earlier page load', async () => {
    await seed('old')
    const client = new QueryClient()
    client.setQueryData(meQuery.queryKey, user('new'))
    client.setQueryData(['ai-settings'], { providers: [] })
    mount(client)
    await vi.waitFor(() => expect(calls).toContain('start'))
    expect(await db.trips.count()).toBe(0)
    expect(client.getQueryData(['ai-settings'])).toEqual({ providers: [] })
  })

  it('drops cached queries when the user changes within the session', async () => {
    const client = new QueryClient()
    client.setQueryData(meQuery.queryKey, user('a'))
    mount(client)
    await vi.waitFor(() => expect(calls).toContain('start'))
    client.setQueryData(['trips'], [{ id: 'a-trip' }])
    await act(async () => {
      client.setQueryData(meQuery.queryKey, user('b'))
    })
    await vi.waitFor(() => expect(client.getQueryData(['trips'])).toBeUndefined())
    expect(client.getQueryData(meQuery.queryKey)).toMatchObject({ id: 'b' })
  })

  it('wipes everything on a 401 from /auth/me after an offline cold start (no previous user)', async () => {
    await seed('old')
    await db.document_files.put({ id: 'd', data: new ArrayBuffer(2) } as never)
    await db.attachment_files.put({ booking_id: 'b', data: new ArrayBuffer(3) })
    const client = new QueryClient()
    mount(client) // offline start: no session known
    await act(async () => {
      await client.fetchQuery(meQuery).catch(() => undefined) // back online: 401
    })
    await vi.waitFor(async () => expect(await db.trips.count()).toBe(0))
    expect(await db.outbox.count()).toBe(0)
    expect(await db.document_files.count()).toBe(0)
    expect(await db.attachment_files.count()).toBe(0)
    expect(await db.getMeta('userId')).toBeUndefined()
    expect(clearTiles).toHaveBeenCalled()
    expect(calls).not.toContain('start')
  })

  it('does not wipe on other /auth/me failures (server down)', async () => {
    await seed('old')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ code: 'x', message: 'x' }, { status: 503 })))
    const client = new QueryClient()
    mount(client)
    await act(async () => {
      await client.fetchQuery(meQuery).catch((e) => expect(e).toBeInstanceOf(ApiError))
    })
    await new Promise((r) => setTimeout(r, 50))
    expect(await db.trips.count()).toBe(1)
    expect(await db.outbox.count()).toBe(1)
  })

  it('claims the store again when the same user signs in without a page load after a 401 wipe', async () => {
    await seed('u1')
    const client = new QueryClient()
    client.setQueryData(meQuery.queryKey, user('u1'))
    mount(client)
    await vi.waitFor(() => expect(calls).toContain('start'))
    await act(async () => {
      await client.fetchQuery({ ...meQuery, staleTime: 0 }).catch(() => undefined) // session ended
    })
    await vi.waitFor(async () => expect(await db.getMeta('userId')).toBeUndefined())
    await whenWiped()
    calls.length = 0
    vi.mocked(fetch).mockResolvedValue(Response.json(user('u1')))
    await act(async () => {
      await client.fetchQuery({ ...meQuery, staleTime: 0 })
    })
    await vi.waitFor(() => expect(calls).toContain('start'))
    expect(await db.getMeta('userId')).toBe('u1')
  })

  it('a user signing in while a 401 wipe hangs ends with a running engine and intact data', async () => {
    await seed('old')
    let release!: () => void
    const { syncEngine } = await import('./instance')
    // The run in flight: the first stop (by the wipe) hangs until released.
    vi.mocked(syncEngine.stop).mockImplementationOnce(async () => {
      await new Promise<void>((r) => (release = r))
      calls.push('stop')
    })
    const client = new QueryClient()
    mount(client)
    await act(async () => {
      await client.fetchQuery(meQuery).catch(() => undefined) // 401 starts the wipe
    })
    // New user signs in while the wipe is still pending.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(user('new'))))
    await act(async () => {
      await client.fetchQuery({ ...meQuery, staleTime: 0 })
    })
    await new Promise((r) => setTimeout(r, 30))
    expect(calls).not.toContain('start') // waits for the wipe
    await act(async () => {
      release()
      await whenWiped()
    })
    await vi.waitFor(() => expect(calls).toContain('start'))
    expect(calls.lastIndexOf('start')).toBeGreaterThan(calls.lastIndexOf('stop'))
    expect(await db.getMeta('userId')).toBe('new')
  })

  it('a slow sign-out wipe cannot erase the next user who signs in right after', async () => {
    await seed('u1')
    const client = new QueryClient()
    client.setQueryData(meQuery.queryKey, user('u1'))
    client.setQueryData(['trips'], [{ id: 'u1-trip' }])
    mount(client)
    await vi.waitFor(() => expect(calls).toContain('start'))
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    vi.mocked(syncEngine.stop).mockImplementationOnce(async () => {
      calls.push('stop')
      await gate
    })
    await act(async () => {
      client.removeQueries({ queryKey: meQuery.queryKey })
    })
    await act(async () => {
      client.setQueryData(meQuery.queryKey, user('u2'))
    })
    await act(async () => {
      release()
      await new Promise((r) => setTimeout(r, 50))
    })
    await vi.waitFor(() => expect(calls.filter((c) => c === 'start')).toHaveLength(2))
    expect(await db.getMeta('userId')).toBe('u2')
    expect(client.getQueryData(['trips'])).toBeUndefined()
    expect(client.getQueryData(meQuery.queryKey)).toMatchObject({ id: 'u2' })
  })

  it('logs a failing step and still runs the next one', async () => {
    await seed('u1')
    const client = new QueryClient()
    client.setQueryData(meQuery.queryKey, user('u1'))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    mount(client)
    await vi.waitFor(() => expect(calls).toContain('start'))
    clearTiles.mockRejectedValueOnce(new Error('boom'))
    await act(async () => {
      client.removeQueries({ queryKey: meQuery.queryKey })
    })
    await vi.waitFor(() => expect(errors).toHaveBeenCalledWith('Offline sync step failed'))
    await act(async () => {
      client.setQueryData(meQuery.queryKey, user('u2'))
    })
    await vi.waitFor(() => expect(calls.filter((c) => c === 'start')).toHaveLength(2))
    errors.mockRestore()
  })
})
