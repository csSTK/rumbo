import { resetUploadStore } from '../../features/journal/uploadStore'
import { abortTileDownloads, clearOfflineTiles } from '../../features/map/offlineTiles'
import { stopAttachmentSync } from './attachments'
import { db } from './db'
import { syncEngine } from './instance'
import { dropNativePushLocal } from '../native/pushNotifications'
import { clearPhotoThumbs } from './photoThumbs'

let pending: Promise<void> | null = null

/**
 * Wipes all local data (every Dexie table incl. outbox, document and ticket copies, private notes, plus map
 * tiles and journal photo thumbnails) after stopping the sync engines, which waits for a run in flight. One wipe at a time
 * for the whole app: calls while one is pending share it.
 */
export function wipeLocalData(): Promise<void> {
  if (pending) return pending
  const run = (async () => {
    void dropNativePushLocal() // native app: unregister with the OS and clear the switch flag; no request (the session may be gone)
    resetUploadStore() // the previous user's file names, errors and queued uploads
    await Promise.all([syncEngine.stop(), stopAttachmentSync()])
    // A running tile download would re-create cache/index entries after the wipe.
    await abortTileDownloads()
    // The new wipe id first: it tells the other tabs, and whatever they cached before seeing it is removed next.
    try {
      await db.clearAll()
    } finally {
      await Promise.all([clearOfflineTiles(), clearPhotoThumbs()])
    }
  })()
  const tracked = run.finally(() => {
    if (pending === tracked) pending = null
  })
  pending = tracked
  return tracked
}

/** Resolves once a pending wipe is done (immediately when there is none). Never rejects. */
export function whenWiped(): Promise<void> {
  return pending ? pending.catch(() => undefined) : Promise.resolve()
}
