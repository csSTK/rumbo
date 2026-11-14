import { useQueryClient } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { photosKey, trackKey, UploadError, uploadPhoto, uploadTrack } from './api'

export interface UploadItem {
  key: number
  name: string
  /** 0..1 while uploading. */
  progress: number
  /** Already translated; set when the upload failed. */
  error: string | null
}

type Kind = 'photo' | 'track'

/**
 * Uploads files one after another (the server rate-limits) and tracks progress and errors per
 * file. A finished photo or track refreshes its list.
 */
export function useUploads(tripId: string, dayId: string) {
  const { t } = useTranslation('journal')
  const client = useQueryClient()
  const [items, setItems] = useState<UploadItem[]>([])
  const nextKey = useRef(0)
  const chain = useRef<Promise<void>>(Promise.resolve())

  const patch = (key: number, change: Partial<UploadItem>) =>
    setItems((all) => all.map((i) => (i.key === key ? { ...i, ...change } : i)))

  function explain(kind: Kind, error: unknown, name: string): string {
    const status = error instanceof UploadError ? error.status : 0
    if (kind === 'track') {
      if (status === 413) return t('track.tooLarge', { name })
      if (status === 422) return t('track.invalid', { name })
      return t('track.failed', { name })
    }
    if (status === 413) return t('upload.tooLarge', { name })
    if (status === 415) return t('upload.wrongType', { name })
    if (status === 429) {
      const wait = error instanceof UploadError ? error.retryAfter : null
      return wait ? t('upload.rateLimited', { count: wait }) : t('upload.rateLimitedNow')
    }
    return t('upload.failed', { name })
  }

  function add(kind: Kind, files: File[]) {
    for (const file of files) {
      const key = nextKey.current++
      setItems((all) => [...all, { key, name: file.name, progress: 0, error: null }])
      chain.current = chain.current.then(async () => {
        try {
          const onProgress = (progress: number) => patch(key, { progress })
          if (kind === 'photo') await uploadPhoto(tripId, dayId, file, onProgress)
          else await uploadTrack(tripId, dayId, file, onProgress)
          setItems((all) => all.filter((i) => i.key !== key))
          await client.invalidateQueries({ queryKey: kind === 'photo' ? photosKey(tripId, dayId) : trackKey(tripId, dayId) })
        } catch (error) {
          patch(key, { error: explain(kind, error, file.name) })
        }
      })
    }
  }

  return {
    items,
    addPhotos: (files: File[]) => add('photo', files),
    addTrack: (file: File) => add('track', [file]),
    dismiss: (key: number) => setItems((all) => all.filter((i) => i.key !== key)),
  }
}
