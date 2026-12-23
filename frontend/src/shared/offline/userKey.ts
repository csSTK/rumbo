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
 * Throws unless the stored data still belongs to the user this tab syncs for (`db.owner`, unset until the
 * engine started). Another tab may have signed out or switched users. Call inside the write's transaction,
 * which must include `meta`.
 */
export async function assertOwnData(db: RumboDb): Promise<void> {
  if (db.owner === undefined || (await db.getMeta<string>(USER_KEY)) === db.owner) return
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
