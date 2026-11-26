import { db } from '../../shared/offline/db'
import { syncEngine } from '../../shared/offline/instance'
import { useLive } from '../../shared/offline/useLive'
import { importCommit, type ImportCommitItem, type WishlistItem, type WishlistItemOut } from './api'
import { readWishlist } from './local'

export function useWishlist(tripId: string): WishlistItem[] | undefined {
  return useLive(() => readWishlist(db, tripId), [tripId])
}

/**
 * Commits an import (online only) and then pulls, so the created items and their places land in
 * the local store and show in `useWishlist`. The pull's outcome does not fail the import: the
 * items are saved either way and arrive with the next sync.
 */
export async function commitImport(tripId: string, items: ImportCommitItem[]): Promise<WishlistItemOut[]> {
  const created = await importCommit(tripId, items)
  await syncEngine.syncNow().catch(() => undefined)
  return created
}
