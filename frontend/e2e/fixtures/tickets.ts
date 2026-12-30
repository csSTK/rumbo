import type { Page } from '@playwright/test'

/** Not a real Wallet pass: the app only looks at the content type. */
export const PKPASS = Buffer.from('PK\u0003\u0004 test pass')
export const PKPASS_TYPE = 'application/vnd.apple.pkpass'

/**
 * Stores a ticket in the app's Dexie database like the offline download does (`attachments` index
 * plus the bytes in `attachment_files`). The database must exist: call it after the first sync.
 */
export function storeTicket(page: Page, tripId: string, bookingId: string, version: number, type: string, text: string): Promise<void> {
  return page.evaluate(
    ([trip, booking, ver, contentType, body]) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('rumbo')
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
          const db = open.result
          const tx = db.transaction(['attachments', 'attachment_files'], 'readwrite')
          const data = new TextEncoder().encode(body).buffer
          tx.objectStore('attachments').put({ booking_id: booking, trip_id: trip, version: ver, type: contentType, size: data.byteLength })
          tx.objectStore('attachment_files').put({ booking_id: booking, data })
          tx.onerror = () => reject(tx.error)
          tx.oncomplete = () => {
            db.close()
            resolve()
          }
        }
      }),
    [tripId, bookingId, version, type, text] as const,
  )
}
