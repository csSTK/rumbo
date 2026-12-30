import { QueryClient } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const uploadPhoto = vi.hoisted(() => vi.fn())
vi.mock('./api', async (orig) => ({ ...(await orig<object>()), uploadPhoto }))

import { db, RumboDb } from '../../shared/offline/db'
import { USER_KEY } from '../../shared/offline/userKey'
import { UploadError } from './api'
import { dismissUpload, enqueueUploads, getUploads, resetUploadStore, retryUpload } from './uploadStore'

/** Another tab on the same database. */
let other: RumboDb

const client = new QueryClient()
const files = (...names: string[]) => names.map((n) => new File(['x'], n))
const names = () => getUploads('t1', 'd1').map((u) => u.name)

beforeEach(async () => {
  uploadPhoto.mockReset()
  other = new RumboDb()
  await db.clearAll()
  await db.setMeta(USER_KEY, 'u1')
})

afterEach(() => {
  vi.restoreAllMocks()
  resetUploadStore()
  other.close()
})

describe('a wipe in another tab', () => {
  it('stops the upload queue and forgets its files', async () => {
    let finish!: () => void
    uploadPhoto.mockReturnValueOnce(new Promise<void>((r) => (finish = r))).mockResolvedValue(undefined)
    enqueueUploads(client, 't1', 'd1', 'photo', files('a.jpg', 'b.jpg'))
    await vi.waitFor(() => expect(uploadPhoto).toHaveBeenCalledTimes(1))
    await other.clearAll()
    await vi.waitFor(() => expect(names()).toEqual([]))
    finish()
    await other.setMeta(USER_KEY, 'u1') // signed in again
    enqueueUploads(client, 't1', 'd1', 'photo', files('c.jpg'))
    await vi.waitFor(() => expect(uploadPhoto).toHaveBeenCalledTimes(2))
    expect(uploadPhoto.mock.calls.map((c) => (c[2] as File).name)).toEqual(['a.jpg', 'c.jpg'])
  })

  it('starts nothing that was queued before the wipe, also when the signal is late', async () => {
    uploadPhoto.mockImplementationOnce(async () => {
      await other.clearAll()
      await other.setMeta(USER_KEY, 'u2')
    })
    enqueueUploads(client, 't1', 'd1', 'photo', files('a.jpg', 'b.jpg'))
    await vi.waitFor(() => expect(names()).toEqual([]))
    expect(uploadPhoto).toHaveBeenCalledTimes(1)
  })

  it('uploads normally while nothing was wiped', async () => {
    uploadPhoto.mockResolvedValue(undefined)
    enqueueUploads(client, 't1', 'd1', 'photo', files('a.jpg', 'b.jpg'))
    await vi.waitFor(() => expect(names()).toEqual([]))
    expect(uploadPhoto).toHaveBeenCalledTimes(2)
  })
})

/** The next `times` reads of the store's meta table fail, like a lost IndexedDB connection. */
function failReads(times: number) {
  const real = db.getMeta.bind(db)
  let left = times
  vi.spyOn(db, 'getMeta').mockImplementation(((key: string) =>
    left-- > 0 ? Promise.reject(new Error('Connection lost')) : real(key)) as typeof db.getMeta)
}

const failed = () => getUploads('t1', 'd1').filter((u) => u.failure).map((u) => u.name)
const sent = () => uploadPhoto.mock.calls.map((c) => (c[2] as File).name)

describe('a failing read of the store', () => {
  beforeEach(() => void uploadPhoto.mockResolvedValue(undefined))

  it('is tried once more when the batch is queued, and everything uploads', async () => {
    failReads(1)
    enqueueUploads(client, 't1', 'd1', 'photo', files('a.jpg', 'b.jpg'))
    await vi.waitFor(() => expect(names()).toEqual([]))
    expect(sent()).toEqual(['a.jpg', 'b.jpg'])
  })

  it('that kept failing when the batch was queued does not doom the batch', async () => {
    failReads(2)
    enqueueUploads(client, 't1', 'd1', 'photo', files('a.jpg', 'b.jpg'))
    await vi.waitFor(() => expect(names()).toEqual([]))
    expect(sent()).toEqual(['a.jpg', 'b.jpg'])
  })

  it('fails the item visibly when the data was wiped between queueing and the first read that works', async () => {
    let finish!: () => void
    uploadPhoto.mockReturnValueOnce(new Promise<void>((r) => (finish = r)))
    enqueueUploads(client, 't1', 'd1', 'photo', files('first.jpg'))
    await vi.waitFor(() => expect(uploadPhoto).toHaveBeenCalledTimes(1))
    failReads(2)
    enqueueUploads(client, 't1', 'd1', 'photo', files('a.jpg'))
    await new Promise((r) => setTimeout(r, 20))
    await other.clearAll()
    await other.setMeta(USER_KEY, 'u1')
    finish()
    await vi.waitFor(() => expect(failed()).toEqual(['a.jpg']))
    expect(sent()).toEqual(['first.jpg'])
  })

  it('is tried once more before an item is sent', async () => {
    uploadPhoto.mockImplementationOnce(async () => failReads(1))
    enqueueUploads(client, 't1', 'd1', 'photo', files('a.jpg', 'b.jpg'))
    await vi.waitFor(() => expect(names()).toEqual([]))
    expect(sent()).toEqual(['a.jpg', 'b.jpg'])
  })

  it('that keeps failing leaves the item as a failed upload, unsent, and goes on with the next', async () => {
    uploadPhoto.mockImplementationOnce(async () => failReads(2))
    enqueueUploads(client, 't1', 'd1', 'photo', files('a.jpg', 'b.jpg', 'c.jpg'))
    await vi.waitFor(() => expect(sent()).toEqual(['a.jpg', 'c.jpg']))
    await vi.waitFor(() => expect(names()).toEqual(['b.jpg']))
    expect(getUploads('t1', 'd1')[0].failure).toEqual({ status: 0, retryAfter: null, code: null })
  })

  it('that never works again drops nothing', async () => {
    uploadPhoto.mockImplementationOnce(async () => failReads(Infinity))
    enqueueUploads(client, 't1', 'd1', 'photo', files('a.jpg', 'b.jpg', 'c.jpg'))
    await vi.waitFor(() => expect(failed()).toEqual(['b.jpg', 'c.jpg']))
    expect(sent()).toEqual(['a.jpg'])
  })
})

describe('a rate-limited upload', () => {
  it('waits for Retry-After and sends the same file again, so all 35 files arrive', async () => {
    let calls = 0
    uploadPhoto.mockImplementation(async () => {
      if (++calls === 31) throw new UploadError(429, 1)
    })
    const all = Array.from({ length: 35 }, (_, i) => `p${i}.jpg`)
    enqueueUploads(client, 't1', 'd1', 'photo', files(...all))
    await vi.waitFor(() => expect(getUploads('t1', 'd1').some((u) => u.waiting)).toBe(true))
    expect(getUploads('t1', 'd1').filter((u) => u.failure)).toEqual([])
    await vi.waitFor(() => expect(names()).toEqual([]), { timeout: 4000 })
    expect(uploadPhoto).toHaveBeenCalledTimes(36)
    expect(new Set(sent())).toEqual(new Set(all))
    expect(sent()[30]).toBe(sent()[31])
  })

  it('goes on with the next file when the waiting one is dismissed', async () => {
    uploadPhoto.mockRejectedValueOnce(new UploadError(429, 60)).mockResolvedValue(undefined)
    enqueueUploads(client, 't1', 'd1', 'photo', files('a.jpg', 'b.jpg'))
    await vi.waitFor(() => expect(getUploads('t1', 'd1')[0]?.waiting).toBe(true))
    dismissUpload('t1', 'd1', getUploads('t1', 'd1')[0].key)
    await vi.waitFor(() => expect(names()).toEqual([]))
    expect(sent()).toEqual(['a.jpg', 'b.jpg'])
  })

  it('does not wait for a file that was dismissed while its request was in flight', async () => {
    let reject!: (error: unknown) => void
    uploadPhoto.mockReturnValueOnce(new Promise<void>((_, r) => (reject = r))).mockResolvedValue(undefined)
    enqueueUploads(client, 't1', 'd1', 'photo', files('a.jpg', 'b.jpg'))
    await vi.waitFor(() => expect(uploadPhoto).toHaveBeenCalledTimes(1))
    dismissUpload('t1', 'd1', getUploads('t1', 'd1')[0].key)
    reject(new UploadError(429, 60))
    await vi.waitFor(() => expect(sent()).toEqual(['a.jpg', 'b.jpg']))
  })
})

describe('a batch dropped by a wipe during a 429 wait', () => {
  it('ends the wait so a later upload starts at once', async () => {
    uploadPhoto.mockRejectedValueOnce(new UploadError(429, 60)).mockResolvedValue(undefined)
    enqueueUploads(client, 't1', 'd1', 'photo', files('a.jpg'))
    await vi.waitFor(() => expect(getUploads('t1', 'd1')[0]?.waiting).toBe(true))
    await other.clearAll()
    await vi.waitFor(() => expect(names()).toEqual([]))
    await other.setMeta(USER_KEY, 'u1') // signed in again
    enqueueUploads(client, 't1', 'd1', 'photo', files('c.jpg'))
    await vi.waitFor(() => expect(sent()).toEqual(['a.jpg', 'c.jpg']))
  })
})

describe('retry', () => {
  it('uploads the same file again after a network error', async () => {
    uploadPhoto.mockRejectedValueOnce(new UploadError(0)).mockResolvedValue(undefined)
    enqueueUploads(client, 't1', 'd1', 'photo', files('a.jpg'))
    await vi.waitFor(() => expect(failed()).toEqual(['a.jpg']))
    const first = uploadPhoto.mock.calls[0][2] as File
    retryUpload(client, 't1', 'd1', getUploads('t1', 'd1')[0].key)
    await vi.waitFor(() => expect(names()).toEqual([]))
    expect(uploadPhoto).toHaveBeenCalledTimes(2)
    expect(uploadPhoto.mock.calls[1][2]).toBe(first)
  })
})

describe('dismissing a queued upload', () => {
  it('removes it from the queue and never sends its file', async () => {
    let finish!: () => void
    uploadPhoto.mockReturnValueOnce(new Promise<void>((r) => (finish = r))).mockResolvedValue(undefined)
    enqueueUploads(client, 't1', 'd1', 'photo', files('1.jpg', '2.jpg', '3.jpg'))
    await vi.waitFor(() => expect(uploadPhoto).toHaveBeenCalledTimes(1))
    dismissUpload('t1', 'd1', getUploads('t1', 'd1')[1].key)
    finish()
    await vi.waitFor(() => expect(names()).toEqual([]))
    expect(sent()).toEqual(['1.jpg', '3.jpg'])
  })
})

describe('the user an upload belongs to', () => {
  it('is sent with every file, as the user the local data belongs to', async () => {
    uploadPhoto.mockResolvedValue(undefined)
    enqueueUploads(client, 't1', 'd1', 'photo', files('a.jpg', 'b.jpg'))
    await vi.waitFor(() => expect(uploadPhoto).toHaveBeenCalledTimes(2))
    expect(uploadPhoto.mock.calls.map((c) => c[4])).toEqual(['u1', 'u1'])
  })

  it('drops the whole batch when the server says the session belongs to somebody else', async () => {
    uploadPhoto.mockRejectedValue(new UploadError(409, null, 'upload_user_mismatch'))
    enqueueUploads(client, 't1', 'd1', 'photo', files('a.jpg', 'b.jpg'))
    await vi.waitFor(() => expect(names()).toEqual([]))
    expect(uploadPhoto).toHaveBeenCalledTimes(1)
  })

  it('keeps a file listed as failed for any other 409', async () => {
    uploadPhoto.mockRejectedValue(new UploadError(409, null, 'something_else'))
    enqueueUploads(client, 't1', 'd1', 'photo', files('a.jpg'))
    await vi.waitFor(() => expect(getUploads('t1', 'd1')[0]?.failure?.status).toBe(409))
  })
})
