import { beforeEach, describe, expect, it, vi } from 'vitest'
const fetchDocumentFile = vi.hoisted(() => vi.fn())
vi.mock('./api', () => ({ fetchDocumentFile }))

import { db } from '../../shared/offline/db'
import { USER_KEY } from '../../shared/offline/userKey'
import { offlineCopy, saveOffline } from './offline'

const meta = { id: 'passport', title: 'Passport' } as never

let finish: (data: ArrayBuffer) => void

beforeEach(async () => {
  db.owner = undefined
  await db.clearAll()
  await db.setMeta(USER_KEY, 'u1')
  fetchDocumentFile.mockReset()
  fetchDocumentFile.mockImplementation(() => new Promise<ArrayBuffer>((r) => (finish = r)))
})

async function download(meanwhile: () => Promise<void>) {
  const saved = saveOffline(meta).catch(() => undefined)
  await vi.waitFor(() => expect(fetchDocumentFile).toHaveBeenCalled())
  await meanwhile()
  finish(new ArrayBuffer(4))
  await saved
}

describe('saveOffline', () => {
  it('keeps the downloaded file', async () => {
    await download(async () => undefined)
    expect((await offlineCopy('passport'))?.data.byteLength).toBe(4)
  })

  it('stores nothing when the download finishes after a wipe', async () => {
    await download(() => db.clearAll())
    expect(await db.document_files.count()).toBe(0)
  })

  it('stores nothing when the download finishes after a user switch', async () => {
    await download(async () => {
      await db.clearAll()
      await db.setMeta(USER_KEY, 'u2')
    })
    expect(await db.document_files.count()).toBe(0)
  })
})
