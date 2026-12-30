import type { QueryClient } from '@tanstack/react-query'
import { db } from '../../shared/offline/db'
import { StaleStoreError, storeGuard, watchStore, WIPE_KEY } from '../../shared/offline/userKey'
import { photosKey, trackDaysKey, trackKey, UploadError, uploadPhoto, uploadTrack } from './api'

export type UploadKind = 'photo' | 'track'

export interface StoredUpload {
  key: number
  name: string
  kind: UploadKind
  /** 0..1 while uploading. */
  progress: number
  /** True while the queue waits out a 429 (Retry-After) before sending this file again. */
  waiting: boolean
  /** Raw failure (translated by the hook); null while running. */
  failure: { status: number; retryAfter: number | null; code: string | null } | null
}

const EMPTY: StoredUpload[] = []
const scopes = new Map<string, StoredUpload[]>()
// The files of listed uploads, so a failed one can be sent again; and the cancel of a running 429 wait.
const fileOf = new Map<number, File>()
const cancels = new Map<number, () => void>()
/** A 429 on one file is waited out at most this often before it counts as failed. */
const MAX_RATE_WAITS = 3
const DEFAULT_WAIT_S = 60
const MAX_WAIT_S = 120
const listeners = new Set<() => void>()
let nextKey = 0
// Bumped by resetUploadStore: queued uploads of an earlier epoch never start, finished ones leave no trace.
let epoch = 0
// Uploads run one after another across the app (the server rate-limits per user).
let chain: Promise<void> = Promise.resolve()

const scopeOf = (tripId: string, dayId: string) => `${tripId}/${dayId}`

function set(scope: string, items: StoredUpload[]) {
  if (items.length === 0) scopes.delete(scope)
  else scopes.set(scope, items)
  listeners.forEach((l) => l())
}

function patch(scope: string, key: number, change: Partial<StoredUpload>) {
  set(scope, (scopes.get(scope) ?? EMPTY).map((i) => (i.key === key ? { ...i, ...change } : i)))
}

export function subscribeUploads(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getUploads(tripId: string, dayId: string): StoredUpload[] {
  return scopes.get(scopeOf(tripId, dayId)) ?? EMPTY
}

export function dismissUpload(tripId: string, dayId: string, key: number) {
  const scope = scopeOf(tripId, dayId)
  fileOf.delete(key)
  cancels.get(key)?.()
  set(scope, (scopes.get(scope) ?? EMPTY).filter((i) => i.key !== key))
}

/** Sends a failed upload again, from the end of the queue. */
export function retryUpload(client: QueryClient, tripId: string, dayId: string, key: number) {
  const scope = scopeOf(tripId, dayId)
  const item = (scopes.get(scope) ?? EMPTY).find((i) => i.key === key)
  const file = fileOf.get(key)
  if (!item || !file || !item.failure) return
  dismissUpload(tripId, dayId, key)
  enqueueUploads(client, tripId, dayId, item.kind, [file])
}

/** Resolves after `seconds`, or at once when the item is dismissed. */
function waitOut(key: number, seconds: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      cancels.delete(key)
      resolve()
    }
    const timer = setTimeout(done, seconds * 1000)
    cancels.set(key, done)
  })
}

/** `read`, tried once more when it fails for another reason than a stale store (Dexie reopens a lost connection). */
function retrying<T>(read: () => Promise<T>): Promise<T> {
  return read().catch((error: unknown) => {
    if (error instanceof StaleStoreError) throw error
    return read()
  })
}

/**
 * For a batch whose guard could not be read when it was queued: passes when the wipe id is still the one
 * seen then. A sign-out or user switch throws `StaleStoreError` (from `storeGuard`); a wipe after which
 * the same user is back is a plain error, so the item fails where the user sees it.
 */
async function checkSinceQueued(wipeAtQueue: string | undefined): Promise<void> {
  await storeGuard(db)
  if ((await db.getMeta<string>(WIPE_KEY)) !== wipeAtQueue) throw new Error('wiped_since_queued')
}

/** Queues files; the upload and the list refresh continue regardless of what is mounted. */
export function enqueueUploads(client: QueryClient, tripId: string, dayId: string, kind: UploadKind, files: File[]) {
  const scope = scopeOf(tripId, dayId)
  const mine = epoch
  const batch = new Set<number>()
  const drop = () => {
    // Also ends a 429 wait in progress, so the global chain moves on.
    batch.forEach((key) => {
      fileOf.delete(key)
      cancels.get(key)?.()
    })
    set(scope, (scopes.get(scope) ?? EMPTY).filter((i) => !batch.has(i.key)))
  }
  // The store as it is now: a wipe or user switch, also in another tab, ends this batch.
  const wipeAtQueue = db.seenWipe
  let unwatch: (() => void) | undefined
  const guard = retrying(() => storeGuard(db)).then(
    (check) => {
      unwatch = watchStore(check, drop)
      return check
    },
    (error: unknown) =>
      error instanceof StaleStoreError
        ? () => Promise.reject(error) // this tab's user is gone already
        : () => checkSinceQueued(wipeAtQueue),
  )
  for (const file of files) {
    const key = nextKey++
    batch.add(key)
    set(scope, [...(scopes.get(scope) ?? EMPTY), { key, name: file.name, kind, progress: 0, waiting: false, failure: null }])
    fileOf.set(key, file)
    chain = chain.then(async () => {
      // The signal can arrive late: look again right before sending.
      try {
        await retrying(await guard)
      } catch (error) {
        if (mine !== epoch) return
        // A store that cannot be read says nothing about the user: keep the file listed, unsent.
        if (error instanceof StaleStoreError) return drop()
        return patch(scope, key, { failure: { status: 0, retryAfter: null, code: null } })
      }
      // Dismissed while it waited in the queue: never send it.
      if (mine !== epoch || !fileOf.has(key)) return
      // The user the local data belongs to (checked just now): the server refuses a session of another user.
      const userId = db.owner ?? db.seenUser
      try {
        const onProgress = (progress: number) => mine === epoch && patch(scope, key, { progress })
        for (let waits = 0; ; waits++) {
          try {
            if (kind === 'photo') await uploadPhoto(tripId, dayId, file, onProgress, userId)
            else await uploadTrack(tripId, dayId, file, onProgress, userId)
            break
          } catch (error) {
            // Queued for a user whose session is gone (another tab signed in as somebody else): drop it like after a user switch.
            if (error instanceof UploadError && error.status === 409 && error.code === 'upload_user_mismatch') return drop()
            // A 429 is a pause, not a failure: wait for Retry-After and send the same file again.
            if (!(error instanceof UploadError) || error.status !== 429 || waits >= MAX_RATE_WAITS) throw error
            // Dismissed or dropped while in flight: nothing to send again, so hold up nobody.
            if (!fileOf.has(key)) return
            patch(scope, key, { waiting: true, progress: 0 })
            await waitOut(key, Math.min(error.retryAfter ?? DEFAULT_WAIT_S, MAX_WAIT_S))
            if (mine !== epoch || !fileOf.has(key)) return
            patch(scope, key, { waiting: false })
          }
        }
        if (mine !== epoch) return
        fileOf.delete(key)
        set(scope, (scopes.get(scope) ?? EMPTY).filter((i) => i.key !== key))
        if (kind === 'track') await client.invalidateQueries({ queryKey: trackDaysKey(tripId) })
        await client.invalidateQueries({ queryKey: kind === 'photo' ? photosKey(tripId, dayId) : trackKey(tripId, dayId) })
      } catch (error) {
        if (mine !== epoch) return
        const failure = error instanceof UploadError
          ? { status: error.status, retryAfter: error.retryAfter, code: error.code }
          : { status: 0, retryAfter: null, code: null }
        patch(scope, key, { failure, waiting: false })
      }
    })
  }
  chain = chain.then(async () => {
    await guard
    unwatch?.()
  })
}

/** Drops every item and stops queued uploads from starting (sign-out, user switch, tests). */
export function resetUploadStore() {
  epoch++
  scopes.clear()
  fileOf.clear()
  cancels.forEach((cancel) => cancel())
  chain = Promise.resolve()
  listeners.forEach((l) => l())
}
