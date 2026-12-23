import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('../../features/map/offlineTiles', () => ({ deleteTripTiles: vi.fn(async () => undefined) }))
vi.mock('./photoThumbs', () => ({ purgeTripPhotoThumbs: vi.fn(async () => undefined) }))
const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('../api/apiFetch', async (orig) => ({ ...(await orig<object>()), apiFetch }))

import { RumboDb } from './db'
import { enqueueChange } from './outbox'
import { createSyncEngine, type SyncEngine } from './sync'
import { onStaleStore, USER_KEY } from './userKey'

/** Two tabs: two connections and two engines on one database. */
let tabA: RumboDb
let tabB: RumboDb
let engine: SyncEngine

const pullBody = () => ({
  cursor: 'c1',
  memberships: [{ trip_id: 't1', role: 'owner' }],
  trips: [{ id: 't1', version: 1, title: 'Old trip' }],
  days: [],
  stops: [],
  places: [],
  route_legs: [],
})

function deferred() {
  let resolve!: (value: unknown) => void
  const promise = new Promise((r) => (resolve = r))
  return { promise, resolve }
}

/** Everything stored, except the marker a wipe leaves. */
async function stored(): Promise<string[]> {
  const found: string[] = []
  for (const table of tabA.tables) {
    for (const key of await table.toCollection().primaryKeys()) found.push(`${table.name}:${String(key)}`)
  }
  return found.filter((k) => k !== 'meta:wipeId')
}

const calls = (method: 'GET' | 'POST') => apiFetch.mock.calls.filter((c) => (c[1]?.method ?? 'GET') === method)

beforeEach(async () => {
  apiFetch.mockReset()
  const name = `wipe-guard-${Math.random()}`
  tabA = new RumboDb(name)
  tabB = new RumboDb(name)
  engine = createSyncEngine(tabB)
  await tabA.setMeta(USER_KEY, 'u1')
})

afterEach(async () => {
  await engine.stop()
  tabB.close()
  await tabA.delete()
})

describe('a wipe in another tab', () => {
  it('a pull answered after the wipe stores nothing', async () => {
    const answer = deferred()
    apiFetch.mockReturnValue(answer.promise)
    const run = engine.syncNow()
    await vi.waitFor(() => expect(apiFetch).toHaveBeenCalled())
    await tabA.clearAll()
    answer.resolve(pullBody())
    await run
    expect(await stored()).toEqual([])
  })

  it('a push answered after the wipe stores nothing and no pull follows', async () => {
    await enqueueChange(tabB, 'trips', 't1', { title: 'Old trip' })
    const answer = deferred()
    apiFetch.mockReturnValueOnce(answer.promise).mockResolvedValue(pullBody())
    const run = engine.syncNow()
    await vi.waitFor(() => expect(apiFetch).toHaveBeenCalled())
    await tabA.clearAll()
    answer.resolve({ results: [{ table: 'trips', id: 't1', status: 'applied', row: { id: 't1', version: 1 } }] })
    expect(await run).toBe('stopped')
    expect(await stored()).toEqual([])
    expect(calls('GET')).toHaveLength(0)
  })

  it('stores nothing of the old run even when the same user is signed in again meanwhile', async () => {
    const answer = deferred()
    apiFetch.mockReturnValue(answer.promise)
    engine.start()
    await vi.waitFor(() => expect(apiFetch).toHaveBeenCalled())
    const run = engine.syncNow()
    await tabA.clearAll()
    await tabA.setMeta(USER_KEY, 'u1')
    answer.resolve(pullBody())
    await run
    // Above all no cursor: a delta applied to an emptied database would lose the older rows for good.
    expect(await stored()).toEqual([`meta:${USER_KEY}`])
  })

  async function startTabB() {
    apiFetch.mockResolvedValue(pullBody())
    engine.start()
    await engine.syncNow()
  }

  it('refuses a write from an open form of the other tab', async () => {
    await startTabB()
    await tabA.clearAll()
    await expect(enqueueChange(tabB, 'trips', 't1', { title: 'typed before sign-out' })).rejects.toThrow(/wiped/)
    expect(await stored()).toEqual([])
  })

  it('neither writes nor syncs for the old user after another user signed in', async () => {
    await startTabB()
    await tabA.clearAll()
    await tabA.setMeta(USER_KEY, 'u2')
    await enqueueChange(tabA, 'trips', 't2', { title: 'u2 trip' })
    apiFetch.mockClear()
    await expect(enqueueChange(tabB, 'trips', 't1', { title: 'u1 text' })).rejects.toThrow(/wiped/)
    expect(await engine.syncNow()).toBe('stopped')
    expect(apiFetch).not.toHaveBeenCalled()
    expect(await tabA.outbox.count()).toBe(1)
  })

  it('writes and syncs again once the same user is signed in again', async () => {
    await startTabB()
    await tabA.clearAll()
    await tabA.setMeta(USER_KEY, 'u1')
    await enqueueChange(tabB, 'trips', 't2', { title: 'new' })
    apiFetch.mockImplementation(async (_path: string, init?: { method?: string }) =>
      init?.method === 'POST'
        ? { results: [{ table: 'trips', id: 't2', status: 'applied', row: { id: 't2', version: 1, title: 'new' } }] }
        : { ...pullBody(), memberships: [{ trip_id: 't2', role: 'owner' }], trips: [] },
    )
    expect(await engine.syncNow()).toBe('ok')
    expect(await tabA.outbox.count()).toBe(0)
    expect(await tabA.trips.get('t2')).toBeDefined()
  })

  it('follows the next user when the tab itself starts syncing for them', async () => {
    await startTabB()
    await engine.stop()
    await tabB.clearAll()
    await tabB.setMeta(USER_KEY, 'u2')
    engine.start()
    await engine.syncNow()
    await enqueueChange(tabB, 'trips', 't2', { title: 'u2 trip' })
    expect(await tabA.outbox.get('trips:t2')).toBeDefined()
  })
})

describe('setMeta in a tab that syncs for a user', () => {
  beforeEach(() => {
    tabB.owner = 'u1'
  })

  it('writes while the stored data is that user\'s', async () => {
    await tabB.setMeta('visited', 'mine')
    expect(await tabA.getMeta('visited')).toBe('mine')
  })

  it('drops a fetched copy quietly after a wipe in another tab', async () => {
    await tabA.clearAll()
    await tabB.setMeta('settings', { userId: 'u1' })
    await tabB.setMeta('members:t1', [])
    expect(await stored()).toEqual([])
  })

  it('drops a fetched copy quietly after a user switch in another tab', async () => {
    await tabA.clearAll()
    await tabA.setMeta(USER_KEY, 'u2')
    await tabB.setMeta('visited', 'old')
    expect(await tabA.getMeta('visited')).toBeUndefined()
  })

  it('still writes the user id and device settings', async () => {
    await tabA.clearAll()
    for (const key of ['locale', 'transitConfig', 'tolls', 'emissionStickers']) {
      await tabB.setMeta(key, 'x')
      expect(await tabA.getMeta(key)).toBe('x')
    }
    await tabB.setMeta(USER_KEY, 'u2')
    expect(await tabA.getMeta(USER_KEY)).toBe('u2')
  })

  it('writes anything before the engine has started', async () => {
    await tabA.clearAll()
    tabB.owner = undefined
    await tabB.setMeta('settings', 'x')
    expect(await tabA.getMeta('settings')).toBe('x')
  })
})

describe('a tab without a running sync engine', () => {
  const stale = vi.fn()
  let off: () => void

  beforeEach(() => {
    stale.mockReset()
    off = onStaleStore(stale)
  })

  afterEach(() => off())

  const write = () => enqueueChange(tabB, 'trips', 't1', { title: 'typed' })

  async function expectAllowed() {
    await write()
    await tabB.setMeta('visited', 'mine')
    expect(await tabA.outbox.get('trips:t1')).toBeDefined()
    expect(await tabA.getMeta('visited')).toBe('mine')
    expect(stale).not.toHaveBeenCalled()
  }

  async function expectRefused() {
    await expect(write()).rejects.toThrow(/wiped/)
    await tabB.setMeta('visited', 'old')
    expect(await tabA.getMeta('visited')).toBeUndefined()
    expect(await tabA.outbox.count()).toBe(0)
    expect(stale).toHaveBeenCalled()
  }

  it('refuses writes after a sign-out in another tab', async () => {
    await tabB.open()
    await tabA.clearAll()
    await expectRefused()
  })

  it('refuses writes after another user signed in in another tab', async () => {
    await tabB.open()
    await tabA.clearAll()
    await tabA.setMeta(USER_KEY, 'u2')
    await expectRefused()
  })

  it('refuses writes after a sign-out when the first sign-in happened while it was open', async () => {
    await tabA.clearAll()
    await tabA.meta.delete(USER_KEY)
    await tabB.open()
    await tabA.setMeta(USER_KEY, 'u1')
    await vi.waitFor(() => expect(tabB.seenUser).toBe('u1'))
    await tabA.clearAll()
    await expectRefused()
  })

  it('writes while the stored user is unchanged (offline start, /auth/me failing, two tabs of one user)', async () => {
    await tabB.open()
    await enqueueChange(tabA, 'trips', 't2', { title: 'other tab' })
    await expectAllowed()
  })

  it('writes on a fresh or evicted database that names no user', async () => {
    await tabA.delete()
    tabA = new RumboDb(tabB.name)
    await tabB.open()
    await expectAllowed()
  })

  it('writes on the first sign-in on a fresh database', async () => {
    await tabA.meta.delete(USER_KEY)
    await tabB.open()
    await tabA.clearAll()
    await tabA.setMeta(USER_KEY, 'u1')
    await expectAllowed()
  })

  it('writes again once the same user signed in again in another tab', async () => {
    await tabB.open()
    await tabA.clearAll()
    await tabA.setMeta(USER_KEY, 'u1')
    await expectAllowed()
  })

  it('writes after signing in as another user in this tab without a page load', async () => {
    await tabB.open()
    await tabB.clearAll()
    await tabB.setMeta(USER_KEY, 'u2')
    await expectAllowed()
  })

  it('follows the user its engine starts for, also while the engine is still starting', async () => {
    await tabB.open()
    await tabA.clearAll()
    await tabA.setMeta(USER_KEY, 'u2')
    apiFetch.mockResolvedValue(pullBody())
    engine.start()
    await expectAllowed()
  })
})
