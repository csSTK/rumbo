import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from './db'
import { enqueueUploads, getUploads } from '../../features/journal/uploadStore'
import { wipeLocalData } from './wipe'

const uploadApi = vi.hoisted(() => ({ uploadPhoto: vi.fn() }))
vi.mock('../../features/journal/api', async (orig) => ({ ...(await orig<object>()), ...uploadApi }))

const clearTiles = vi.fn(async () => undefined)
vi.mock('../../features/map/offlineTiles', () => ({
  clearOfflineTiles: () => clearTiles(),
  abortTileDownloads: async () => undefined,
}))
const dropNativePushLocal = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../native/pushNotifications', () => ({ dropNativePushLocal }))
vi.mock('./instance', () => ({ syncEngine: { start: vi.fn(), stop: vi.fn(async () => undefined) } }))

beforeEach(async () => {
  clearTiles.mockClear()
  await db.clearAll()
})

describe('wipeLocalData', () => {
  it('drops the native push registration locally (no request: the session may be gone)', async () => {
    await wipeLocalData()
    expect(dropNativePushLocal).toHaveBeenCalledOnce()
  })

  it('empties the upload store and never starts a queued upload', async () => {
    let finish!: () => void
    uploadApi.uploadPhoto.mockImplementation(() => new Promise<void>((r) => (finish = r)))
    const client = { invalidateQueries: vi.fn() } as never
    const f = (n: string) => new File(['x'], n, { type: 'image/jpeg' })
    enqueueUploads(client, 't', 'd', 'photo', [f('a.jpg'), f('b.jpg')])
    await vi.waitFor(() => expect(uploadApi.uploadPhoto).toHaveBeenCalledTimes(1))
    await wipeLocalData()
    expect(getUploads('t', 'd')).toHaveLength(0)
    finish()
    await new Promise((r) => setTimeout(r, 10))
    expect(uploadApi.uploadPhoto).toHaveBeenCalledTimes(1)
    expect(getUploads('t', 'd')).toHaveLength(0)
  })

  it('removes the stored trip member lists (names and emails of other members)', async () => {
    await db.setMeta('members:t1', [{ user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' }])
    await db.setMeta('invite-links:t1', [{ id: 'l1', role: 'editor', members: [] }])
    await wipeLocalData()
    expect(await db.getMeta('members:t1')).toBeUndefined()
    expect(await db.getMeta('invite-links:t1')).toBeUndefined()
  })

  it('removes the stored indoor ideas of every day', async () => {
    const copy = { ideas: { anchor: null, radius_m: 5000, ideas: [] }, fetchedAt: '2026-12-11T10:00:00Z' }
    await db.setMeta('indoor:t1:d1', copy)
    await db.setMeta('indoor:t1:d2', copy)
    await wipeLocalData()
    expect(await db.getMeta('indoor:t1:d1')).toBeUndefined()
    expect(await db.getMeta('indoor:t1:d2')).toBeUndefined()
  })

  it('removes offline document and ticket copies, the user marker and the map tiles', async () => {
    await db.setMeta('userId', 'u1')
    await db.document_files.put({ id: 'passport', data: new ArrayBuffer(8) } as never)
    await db.attachment_files.put({ booking_id: 'b', data: new ArrayBuffer(3) })
    await wipeLocalData()
    expect(await db.document_files.count()).toBe(0)
    expect(await db.attachment_files.count()).toBe(0)
    expect(await db.getMeta('userId')).toBeUndefined()
    expect(clearTiles).toHaveBeenCalledTimes(1)
  })

  it('deletes the journal photo thumbnail cache', async () => {
    const del = vi.fn(async () => true)
    vi.stubGlobal('caches', { delete: del })
    await wipeLocalData()
    vi.unstubAllGlobals()
    expect(del).toHaveBeenCalledWith('rumbo-photo-thumbs')
  })

  it('asks the service worker to drop in-flight thumbnail fetches before wiping', async () => {
    const del = vi.fn(async () => true)
    vi.stubGlobal('caches', { delete: del })
    const posted: unknown[] = []
    vi.stubGlobal('navigator', {
      serviceWorker: {
        controller: {
          postMessage: (msg: unknown, ports: MessagePort[]) => {
            posted.push(msg)
            ports[0].postMessage('done')
          },
        },
      },
    })
    await wipeLocalData()
    vi.unstubAllGlobals()
    expect(posted).toEqual([{ type: 'PURGE_PHOTO_THUMBS' }])
    expect(del).toHaveBeenCalledWith('rumbo-photo-thumbs')
  })

  it('removes private notes and their queued writes on a user switch', async () => {
    await db.private_notes.put({ id: 'n1', version: 1, trip_id: 't1', text: 'secret' })
    await db.outbox.put({ key: 'private_notes:n2', table: 'private_notes', id: 'n2', base_version: null, deleted: false, data: { text: 'x' }, rev: 1 })
    await wipeLocalData()
    expect(await db.private_notes.count()).toBe(0)
    expect(await db.outbox.count()).toBe(0)
  })

  it('leaves no Dexie table out of the wipe', async () => {
    for (const table of db.tables) {
      if (table.name === 'meta') await db.setMeta('k', 1)
      else if (table.name === 'document_files') await db.document_files.put({ id: 'd', data: new ArrayBuffer(1) } as never)
    }
    await wipeLocalData()
    // All that stays is the marker telling other tabs that a wipe happened (no user data).
    expect(await db.meta.toCollection().primaryKeys()).toEqual(['wipeId'])
    const counts = await Promise.all(db.tables.filter((t) => t.name !== 'meta').map((t) => t.count()))
    expect(counts.every((c) => c === 0)).toBe(true)
  })
})
