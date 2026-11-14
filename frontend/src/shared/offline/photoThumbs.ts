/** Cache Storage name of the journal photo thumbnails (filled by the service worker, see sw.ts). */
export const PHOTO_THUMB_CACHE = 'rumbo-photo-thumbs'

/** Matches GET /api/trips/{trip}/photos/{photo}/thumb. Shared by the service worker and its tests. */
export const PHOTO_THUMB_PATH = /^\/api\/trips\/[^/]+\/photos\/[^/]+\/thumb$/

/** Removes every cached thumbnail (sign-out: another user may sign in on this device). */
export async function clearPhotoThumbs(): Promise<void> {
  if (typeof caches === 'undefined') return
  await caches.delete(PHOTO_THUMB_CACHE)
}
