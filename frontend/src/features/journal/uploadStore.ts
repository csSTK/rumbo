import type { QueryClient } from '@tanstack/react-query'
import { photosKey, trackDaysKey, trackKey, UploadError, uploadPhoto, uploadTrack } from './api'

export type UploadKind = 'photo' | 'track'

export interface StoredUpload {
  key: number
  name: string
  kind: UploadKind
  /** 0..1 while uploading. */
  progress: number
  /** Raw failure (translated by the hook); null while running. */
  failure: { status: number; retryAfter: number | null; code: string | null } | null
}

const EMPTY: StoredUpload[] = []
const scopes = new Map<string, StoredUpload[]>()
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
  set(scope, (scopes.get(scope) ?? EMPTY).filter((i) => i.key !== key))
}

/** Queues files; the upload and the list refresh continue regardless of what is mounted. */
export function enqueueUploads(client: QueryClient, tripId: string, dayId: string, kind: UploadKind, files: File[]) {
  const scope = scopeOf(tripId, dayId)
  const mine = epoch
  for (const file of files) {
    const key = nextKey++
    set(scope, [...(scopes.get(scope) ?? EMPTY), { key, name: file.name, kind, progress: 0, failure: null }])
    chain = chain.then(async () => {
      if (mine !== epoch) return
      try {
        const onProgress = (progress: number) => mine === epoch && patch(scope, key, { progress })
        if (kind === 'photo') await uploadPhoto(tripId, dayId, file, onProgress)
        else await uploadTrack(tripId, dayId, file, onProgress)
        if (mine !== epoch) return
        set(scope, (scopes.get(scope) ?? EMPTY).filter((i) => i.key !== key))
        if (kind === 'track') await client.invalidateQueries({ queryKey: trackDaysKey(tripId) })
        await client.invalidateQueries({ queryKey: kind === 'photo' ? photosKey(tripId, dayId) : trackKey(tripId, dayId) })
      } catch (error) {
        if (mine !== epoch) return
        const failure = error instanceof UploadError
          ? { status: error.status, retryAfter: error.retryAfter, code: error.code }
          : { status: 0, retryAfter: null, code: null }
        patch(scope, key, { failure })
      }
    })
  }
}

/** Drops every item and stops queued uploads from starting (sign-out, user switch, tests). */
export function resetUploadStore() {
  epoch++
  scopes.clear()
  chain = Promise.resolve()
  listeners.forEach((l) => l())
}
