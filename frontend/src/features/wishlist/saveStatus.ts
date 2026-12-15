import type { TFunction } from 'i18next'

export interface SaveStatus {
  text: string
  error: boolean
}

/**
 * Runs a 'Save to wishlist' callback and turns its outcome into the status line: saved, already on
 * the list (the callback answers 'already') or a translated failure (a rejected save never escapes).
 */
export async function wishlistSaveStatus(
  save: () => Promise<'saved' | 'already'> | void,
  name: string,
  t: TFunction,
): Promise<SaveStatus> {
  try {
    const outcome = await save()
    return { text: t(outcome === 'already' ? 'wishlist:alreadySaved' : 'wishlist:savedToWishlist', { name }), error: false }
  } catch {
    return { text: t('wishlist:saveFailed', { name }), error: true }
  }
}
