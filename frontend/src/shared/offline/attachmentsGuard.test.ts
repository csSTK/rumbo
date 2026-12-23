import { beforeEach, describe, expect, it, vi } from 'vitest'
const fetchAttachment = vi.hoisted(() => vi.fn())
vi.mock('../../features/bookings/api', () => ({ fetchAttachment }))

import { reconcileAttachments, stopAttachmentSync } from './attachments'
import { db, RumboDb } from './db'
import { USER_KEY } from './userKey'

/** Another tab: a second connection to the app's database. */
const otherTab = new RumboDb()
let finish: (blob: Blob) => void

beforeEach(async () => {
  await stopAttachmentSync()
  db.owner = undefined
  await db.clearAll()
  await db.setMeta(USER_KEY, 'u1')
  db.owner = 'u1'
  await db.trips.put({ id: 't', version: 1 })
  await db.memberships.put({ trip_id: 't', role: 'owner' })
  await db.bookings.put({ id: 'b', trip_id: 't', version: 1, has_attachment: true })
  await db.offline_trips.put({ trip_id: 't' })
  fetchAttachment.mockReset()
  fetchAttachment.mockImplementation(() => new Promise<Blob>((r) => (finish = r)))
})

const ticket = () => ({ type: 'application/pdf', arrayBuffer: async () => new ArrayBuffer(3) }) as Blob

async function download(meanwhile: () => Promise<void>) {
  const run = reconcileAttachments()
  await vi.waitFor(() => expect(fetchAttachment).toHaveBeenCalled())
  await meanwhile()
  finish(ticket())
  return run
}

describe('ticket download in a tab while another tab', () => {
  it('nothing happens: the ticket is stored', async () => {
    await download(async () => undefined)
    expect(await db.attachment_files.count()).toBe(1)
  })

  it('wipes: stores nothing', async () => {
    await download(() => otherTab.clearAll())
    expect(await db.attachment_files.count()).toBe(0)
    expect(await db.attachments.count()).toBe(0)
  })

  it('switches the user: stores nothing', async () => {
    await download(async () => {
      await otherTab.clearAll()
      await otherTab.setMeta(USER_KEY, 'u2')
    })
    expect(await db.attachment_files.count()).toBe(0)
    expect(await db.attachments.count()).toBe(0)
  })

  it('had already signed out: asks for nothing and does not fail', async () => {
    await otherTab.clearAll()
    await expect(reconcileAttachments()).resolves.toEqual({ failed: 0 })
    expect(fetchAttachment).not.toHaveBeenCalled()
  })
})
