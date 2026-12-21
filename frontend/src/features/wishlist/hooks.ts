import { db } from '../../shared/offline/db'
import { syncEngine } from '../../shared/offline/instance'
import { useLive } from '../../shared/offline/useLive'
import { importCommit, type ImportCommitItem, type WishlistItem, type WishlistItemOut } from './api'
import { readWishlist } from './local'

export function useWishlist(tripId: string): WishlistItem[] | undefined {
  return useLive(() => readWishlist(db, tripId), [tripId])
}

const PULL_WAIT_MS = 10_000

/**
 * Commits an import (online only) and then pulls, so the created items and their places land in
 * the local store and show in `useWishlist`. The pull's outcome does not fail the import: the
 * items are saved either way and arrive with the next sync; a pull that is slow is not waited for
 * beyond `PULL_WAIT_MS`. `onSlow` fires once when the commit itself has no answer after `slowMs`
 * (the outcome is then unknown); the promise still settles with the real answer.
 */
export async function commitImport(
  tripId: string,
  items: ImportCommitItem[],
  options: { slowMs?: number; onSlow?: () => void } = {},
): Promise<WishlistItemOut[]> {
  const timer = options.onSlow ? setTimeout(options.onSlow, options.slowMs ?? 30_000) : undefined
  let created: WishlistItemOut[]
  try {
    created = await importCommit(tripId, items)
  } finally {
    clearTimeout(timer)
  }
  let wait: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    syncEngine.syncNow().catch(() => undefined),
    new Promise((resolve) => { wait = setTimeout(resolve, PULL_WAIT_MS) }),
  ])
  clearTimeout(wait)
  return created
}
