import { liveQuery } from 'dexie'
import type { RumboDb } from './db'

/** Dexie `meta` key holding the id of the user the local data belongs to. */
export const USER_KEY = 'userId'

/** Dexie `meta` key `clearAll` gives a new value on every wipe, so work started before it can tell. */
export const WIPE_KEY = 'wipeId'

/**
 * `meta` keys that hold nothing personal (or say whose data it is): `setMeta` writes them even in a tab
 * whose user is gone. Every other key is a copy of the user's data.
 */
export const DEVICE_META_KEYS: ReadonlySet<string> = new Set([USER_KEY, WIPE_KEY, 'locale', 'transitConfig', 'tolls', 'emissionStickers'])

let staleHandler: (() => void) | null = null

/** Registers the app's reaction to a tab whose user is gone (one at a time); returns the unregister function. */
export function onStaleStore(next: () => void): () => void {
  staleHandler = next
  return () => {
    if (staleHandler === next) staleHandler = null
  }
}

/** A write refused because the local data was wiped, or belongs to another user by now. */
export class StaleStoreError extends Error {
  constructor() {
    super('The local data was wiped or belongs to another user')
    this.name = 'StaleStoreError'
  }
}

/**
 * Throws unless the stored data still belongs to this tab's user: the one it syncs for (`db.owner`), or
 * without a running engine the one it has seen (`db.seenUser`). Another tab may have signed out or
 * switched users. A tab that never saw a user writes. Call inside the write's transaction, which must
 * include `meta`.
 */
export async function assertOwnData(db: RumboDb): Promise<void> {
  const stored = await db.getMeta<string>(USER_KEY) // first: opening the database sets `seenUser`
  const mine = db.owner ?? db.seenUser
  if (mine === undefined || stored === mine) return
  staleHandler?.()
  throw new StaleStoreError()
}

/**
 * For work that waits for the network: call before it starts. The returned check throws once the data was
 * wiped (even if the same user signed in again) or changed owner; call it inside the write's transaction.
 */
export async function storeGuard(db: RumboDb): Promise<() => Promise<void>> {
  const wipe = await db.getMeta<string>(WIPE_KEY)
  await assertOwnData(db)
  return async () => {
    if ((await db.getMeta<string>(WIPE_KEY)) !== wipe) throw new StaleStoreError()
    await assertOwnData(db)
  }
}

/**
 * Calls `onStale` as soon as `check` (from `storeGuard`) refuses, whichever tab wiped the data or
 * switched users: Dexie's live queries reach every tab. The signal can arrive late, so still run `check`
 * right before writing. Returns the unsubscribe function.
 */
export function watchStore(check: () => Promise<void>, onStale: () => void): () => void {
  const subscription = liveQuery(check).subscribe({
    error: (error) => {
      if (error instanceof StaleStoreError) onStale()
    },
  })
  return () => subscription.unsubscribe()
}
