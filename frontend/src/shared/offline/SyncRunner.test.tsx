import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { meQuery } from '../../features/auth/api'
import { db } from './db'
import { SyncRunner } from './SyncRunner'

const calls: string[] = []
const clearTiles = vi.fn(async () => undefined)
vi.mock('../../features/map/offlineTiles', () => ({ clearOfflineTiles: () => clearTiles() }))
vi.mock('./instance', () => ({
  syncEngine: {
    start: vi.fn(() => void calls.push('start')),
    stop: vi.fn(async () => void calls.push('stop')),
  },
}))

const user = (id: string) => ({ id, email: `${id}@x.io`, display_name: null })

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
  calls.length = 0
  clearTiles.mockClear()
  await db.clearAll()
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ code: 'unauthorized', message: 'x' }, { status: 401 })))
})
afterEach(() => vi.unstubAllGlobals())

describe('SyncRunner', () => {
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
})
