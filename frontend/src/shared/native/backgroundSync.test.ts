import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Event = (taskId: string) => void | Promise<void>
const plugin = vi.hoisted(() => ({
  configure: vi.fn(async (_config: Record<string, unknown>, _onEvent: unknown, _onTimeout?: unknown) => 2),
  finish: vi.fn((_taskId: string) => undefined),
  stop: vi.fn(async () => true),
  NETWORK_TYPE_ANY: 1,
}))
vi.mock('@transistorsoft/capacitor-background-fetch', () => ({ BackgroundFetch: plugin }))

import { RumboDb } from '../offline/db'
import { enqueueChange } from '../offline/outbox'
import { createSyncEngine, type SyncEngine } from '../offline/sync'
import { startBackgroundSync, WAKE_BUDGET_MS } from './backgroundSync'

const T1 = '00000000-0000-4000-8000-000000000001'
const NOW = '2026-11-09T10:00:00Z'
const MIN30 = 30 * 60_000

let db: RumboDb
let engine: SyncEngine
let fetchMock: ReturnType<typeof vi.fn>
let signedIn = true
const hung: (() => void)[] = []
/** A server that never answers; released in afterEach so the engine can stop. */
const hang = () =>
  new Promise<Response>((_resolve, reject) => {
    hung.push(() => reject(new TypeError('released')))
  })
let n = 0

function pullBody() {
  return { cursor: NOW, memberships: [], trips: [], days: [], stops: [], places: [], route_legs: [] }
}
const pushes = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST')

async function queueChange() {
  await db.trips.put({ id: T1, version: 1, created_at: NOW, updated_at: NOW, deleted_at: null, title: 'Coast' } as never)
  await enqueueChange(db, 'trips', T1, { title: 'Coast 2' })
}

function nativeWindow(on: boolean, origin = 'localhost') {
  vi.stubGlobal('Capacitor', undefined)
  ;(window as unknown as { Capacitor?: unknown }).Capacitor = on ? { isNativePlatform: () => true, getPlatform: () => 'android' } : undefined
  vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, protocol: 'https:', port: '', hostname: origin } as Location)
}

async function register(): Promise<{ wake: Event; timeout: Event; stop: () => Promise<void> }> {
  const stop = await startBackgroundSync({ engine, isSignedIn: () => signedIn })
  const call = plugin.configure.mock.calls[0]
  return { wake: call[1] as Event, timeout: call[2] as Event, stop }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(new Date('2026-11-09T10:00:00Z'))
  n += 1
  db = new RumboDb(`bgsync-${n}`)
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const { changes } = JSON.parse(init.body as string) as { changes: { table: string; id: string }[] }
      return Promise.resolve(
        Response.json({ results: changes.map((c) => ({ table: c.table, id: c.id, status: 'applied', row: null })) }),
      )
    }
    return Promise.resolve(Response.json(pullBody()))
  })
  engine = createSyncEngine(db)
  signedIn = true
  plugin.configure.mockClear()
  plugin.finish.mockClear()
  nativeWindow(true, 'rumbo.example.org')
})
afterEach(async () => {
  hung.splice(0).forEach((release) => release())
  await engine.stop()
  db.close()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  ;(window as unknown as { Capacitor?: unknown }).Capacitor = undefined
})

describe('registration', () => {
  it('configures a 30 minute interval that needs a network', async () => {
    await register()
    expect(plugin.configure).toHaveBeenCalledTimes(1)
    expect(plugin.configure.mock.calls[0][0]).toMatchObject({ minimumFetchInterval: 30, requiredNetworkType: 1 })
  })

  it('registers nothing on the web', async () => {
    nativeWindow(false)
    await register().catch(() => undefined)
    expect(plugin.configure).not.toHaveBeenCalled()
  })

  it('registers nothing on the shell origin', async () => {
    nativeWindow(true, 'localhost')
    await startBackgroundSync({ engine, isSignedIn: () => true })
    expect(plugin.configure).not.toHaveBeenCalled()
  })

  it('stops the plugin on teardown', async () => {
    const { stop } = await register()
    await stop()
    expect(plugin.stop).toHaveBeenCalled()
  })
})

describe('a wake', () => {
  it('pushes a queued entry, pulls and finishes', async () => {
    await queueChange()
    const { wake } = await register()
    fetchMock.mockClear()
    await wake('task-1')
    expect(pushes()).toHaveLength(1)
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1) // the pull
    expect(await db.outbox.count()).toBe(0)
    expect(plugin.finish).toHaveBeenCalledExactlyOnceWith('task-1')
  })

  it('does nothing within 30 minutes of the last completed run, but still finishes', async () => {
    const { wake } = await register()
    await engine.syncNow()
    fetchMock.mockClear()
    vi.setSystemTime(Date.now() + MIN30 - 1000)
    await wake('task-1')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(plugin.finish).toHaveBeenCalledExactlyOnceWith('task-1')
    vi.setSystemTime(Date.now() + 2000)
    await wake('task-2')
    expect(fetchMock).toHaveBeenCalled()
    expect(plugin.finish).toHaveBeenLastCalledWith('task-2')
  })

  it('does nothing while offline, but still finishes', async () => {
    await queueChange()
    const { wake } = await register()
    fetchMock.mockClear()
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await wake('task-1')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await db.outbox.count()).toBe(1)
    expect(plugin.finish).toHaveBeenCalledExactlyOnceWith('task-1')
  })

  it('does nothing when signed out, but still finishes', async () => {
    await queueChange()
    const { wake } = await register()
    fetchMock.mockClear()
    signedIn = false
    await wake('task-1')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(plugin.finish).toHaveBeenCalledExactlyOnceWith('task-1')
  })

  it('shares a foreground run in flight: one push request per entry', async () => {
    await queueChange()
    const { wake } = await register()
    fetchMock.mockClear()
    const foreground = engine.syncNow()
    await wake('task-1')
    await foreground
    expect(pushes()).toHaveLength(1)
    expect(plugin.finish).toHaveBeenCalledExactlyOnceWith('task-1')
  })

  it('finishes at the budget and keeps the entry queued when the server is slow', async () => {
    await queueChange()
    const { wake } = await register()
    fetchMock.mockImplementation(hang)
    const done = wake('task-1')
    await vi.advanceTimersByTimeAsync(WAKE_BUDGET_MS + 1)
    await done
    expect(plugin.finish).toHaveBeenCalledExactlyOnceWith('task-1')
    expect(await db.outbox.count()).toBe(1)
  })

  it('finishes on the OS timeout once, keeping the entry queued', async () => {
    await queueChange()
    const { wake, timeout } = await register()
    fetchMock.mockImplementation(hang)
    void wake('task-1')
    await vi.advanceTimersByTimeAsync(10)
    await timeout('task-1')
    expect(plugin.finish).toHaveBeenCalledExactlyOnceWith('task-1')
    await vi.advanceTimersByTimeAsync(WAKE_BUDGET_MS + 1)
    expect(plugin.finish).toHaveBeenCalledTimes(1)
    expect(await db.outbox.count()).toBe(1)
  })

  it('finishes each wake once when the plugin reuses one task id', async () => {
    const gates: (() => void)[] = []
    const fake = {
      lastCompletedAt: () => null,
      syncNow: vi.fn(() => new Promise<'ok'>((resolve) => void gates.push(() => resolve('ok')))),
    }
    await startBackgroundSync({ engine: fake, isSignedIn: () => true })
    const [, wake, timeout] = plugin.configure.mock.calls[0] as unknown as [unknown, Event, Event]
    const first = wake('fetch')
    await vi.advanceTimersByTimeAsync(10)
    await timeout('fetch') // wake 1 ends by the OS timeout
    expect(plugin.finish).toHaveBeenCalledTimes(1)
    const second = wake('fetch') // wake 2, same id, still running
    await vi.advanceTimersByTimeAsync(10)
    gates[0]() // wake 1's late completion must not finish wake 2
    await first
    expect(plugin.finish).toHaveBeenCalledTimes(1)
    gates[1]()
    await second
    expect(plugin.finish).toHaveBeenCalledTimes(2)
  })

  it('lets only the newest wake of a reused task id call finish', async () => {
    const gates: (() => void)[] = []
    const fake = {
      lastCompletedAt: () => null,
      syncNow: vi.fn(() => new Promise<'ok'>((resolve) => void gates.push(() => resolve('ok')))),
    }
    await startBackgroundSync({ engine: fake, isSignedIn: () => true })
    const [, wake, timeout] = plugin.configure.mock.calls[0] as unknown as [unknown, Event, Event]
    const first = wake('fetch')
    await vi.advanceTimersByTimeAsync(10)
    const second = wake('fetch') // wake 1 is still open
    await vi.advanceTimersByTimeAsync(10)
    expect(plugin.finish).not.toHaveBeenCalled()
    gates[0]()
    await first
    expect(plugin.finish).not.toHaveBeenCalled()
    await timeout('fetch') // the OS timeout belongs to the newest wake
    expect(plugin.finish).toHaveBeenCalledTimes(1)
    gates[1]()
    await second
    expect(plugin.finish).toHaveBeenCalledTimes(1)
  })

  it('finishes when the run fails', async () => {
    await queueChange()
    const { wake } = await register()
    fetchMock.mockRejectedValue(new TypeError('network'))
    await wake('task-1')
    expect(plugin.finish).toHaveBeenCalledExactlyOnceWith('task-1')
    expect(await db.outbox.count()).toBe(1)
  })
})
