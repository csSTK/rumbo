import { useQueryClient } from '@tanstack/react-query'
import { useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { dismissUpload, enqueueUploads, getUploads, subscribeUploads, type StoredUpload, type UploadKind } from './uploadStore'

export interface UploadItem {
  key: number
  name: string
  /** 0..1 while uploading. */
  progress: number
  /** Already translated; set when the upload failed. */
  error: string | null
}

/**
 * Uploads files one after another (the server rate-limits) and tracks progress and errors per
 * file. The queue lives in a module-level store keyed by trip and day, so it survives unmounts;
 * a finished photo or track refreshes its list whether or not this component is still mounted.
 */
export function useUploads(tripId: string, dayId: string) {
  const { t } = useTranslation('journal')
  const client = useQueryClient()
  const stored = useSyncExternalStore(
    subscribeUploads,
    () => getUploads(tripId, dayId),
    () => getUploads(tripId, dayId),
  )

  function explain(item: StoredUpload): string {
    const { status, retryAfter, code } = item.failure ?? { status: 0, retryAfter: null, code: null }
    const name = item.name
    if (item.kind === 'track') {
      if (status === 413) return t('track.tooLarge', { name })
      if (status === 422) return t('track.invalid', { name })
      return t('track.failed', { name })
    }
    if (code === 'storage_quota_exceeded') return t('upload.quotaExceeded')
    if (status === 413) return t('upload.tooLarge', { name })
    if (status === 415) return t('upload.wrongType', { name })
    if (status === 429) return retryAfter ? t('upload.rateLimited', { count: retryAfter }) : t('upload.rateLimitedNow')
    return t('upload.failed', { name })
  }

  const items: UploadItem[] = stored.map((i) => ({
    key: i.key,
    name: i.name,
    progress: i.progress,
    error: i.failure ? explain(i) : null,
  }))
  const add = (kind: UploadKind, files: File[]) => enqueueUploads(client, tripId, dayId, kind, files)

  return {
    items,
    addPhotos: (files: File[]) => add('photo', files),
    addTrack: (file: File) => add('track', [file]),
    dismiss: (key: number) => dismissUpload(tripId, dayId, key),
  }
}
