import { apiFetch, ApiError } from '../../shared/api/apiFetch'
import { readCsrfToken } from '../../shared/api/csrf'
import { reportUnauthorized } from '../../shared/api/unauthorized'

/** A journal entry as the UI sees it (a row of the synced `journal_entries` table). */
export interface JournalEntry {
  id: string
  version: number
  day_id: string
  /** Set by the server to the creator; null after the author left the trip or before the first sync of a local entry. */
  author_user_id: string | null
  text: string
  created_at?: string
  updated_at?: string
}

/** Same cap as the server's row schema; longer text is cut. */
export const JOURNAL_TEXT_MAX = 20000

/** A journal photo (online-only; GET /api/trips/{trip}/days/{day}/photos). */
export interface JournalPhoto {
  id: string
  day_id: string
  uploader_user_id: string | null
  width: number
  height: number
  taken_at: string | null
  caption: string | null
  content_type: string
  created_at: string
}

/** The GPX track imported for a day (online-only; GET .../days/{day}/track, 404 = none). */
export interface JournalTrack {
  id: string
  day_id: string
  point_count: number
  source: string
  created_at: string
  /** GeoJSON LineString, [lon, lat] pairs, already simplified to at most 5000 points. */
  geometry: { type: 'LineString'; coordinates: [number, number][] }
}

export const thumbUrl = (tripId: string, photoId: string) => `/api/trips/${tripId}/photos/${photoId}/thumb`
export const photoUrl = (tripId: string, photoId: string) => `/api/trips/${tripId}/photos/${photoId}/file`

export const photosKey = (tripId: string, dayId: string) => ['journal', 'photos', tripId, dayId] as const
export const trackKey = (tripId: string, dayId: string) => ['journal', 'track', tripId, dayId] as const

export function fetchPhotos(tripId: string, dayId: string): Promise<JournalPhoto[]> {
  return apiFetch<JournalPhoto[]>(`/trips/${tripId}/days/${dayId}/photos`)
}

/** The day's track, or null when none is imported. */
export async function fetchTrack(tripId: string, dayId: string): Promise<JournalTrack | null> {
  try {
    return await apiFetch<JournalTrack>(`/trips/${tripId}/days/${dayId}/track`)
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null
    throw error
  }
}

// ---- uploads and edits (online only) --------------------------------------------------------

/** A failed journal upload: the HTTP status (0 = network error or abort) and, for 429, the Retry-After seconds. */
export class UploadError extends Error {
  readonly status: number
  readonly retryAfter: number | null
  /** The server's machine-readable error code, when the response had one. */
  readonly code: string | null
  constructor(status: number, retryAfter: number | null = null, code: string | null = null) {
    super(`Upload failed (${status})`)
    this.name = 'UploadError'
    this.status = status
    this.retryAfter = retryAfter
    this.code = code
  }
}

function errorCode(body: string): string | null {
  try {
    const code = (JSON.parse(body) as { code?: unknown }).code
    return typeof code === 'string' ? code : null
  } catch {
    return null
  }
}

/** An upload that sends no progress for this long is aborted, so one stalled request cannot block the queue. */
export const UPLOAD_STALL_MS = 60_000

/** Once the body is sent, the server decodes, resizes and stores the file; it gets this long to answer. */
export const UPLOAD_RESPONSE_MS = 300_000

/** Names the user an upload was queued for; the server refuses it (409 `upload_user_mismatch`) when the session is another user's. */
export const USER_HEADER = 'X-Rumbo-User'

/**
 * POSTs a file as multipart `file` with upload progress (fetch has none, so XHR). Carries the
 * session cookie and the CSRF token like apiFetch. `onProgress` gets 0..1; rejects with UploadError.
 */
export function uploadFile<T>(path: string, file: File, onProgress?: (fraction: number) => void, userId?: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', `/api${path}`)
    xhr.withCredentials = true
    const csrf = readCsrfToken()
    if (csrf !== null) xhr.setRequestHeader('X-CSRF-Token', csrf)
    if (userId) xhr.setRequestHeader(USER_HEADER, userId)
    // Inactivity timeout: restarted by every progress event, so a slow but moving upload is never cut off.
    let stall: ReturnType<typeof setTimeout> | undefined
    let bodySent = false
    const watch = (ms = UPLOAD_STALL_MS) => {
      clearTimeout(stall)
      stall = setTimeout(() => xhr.abort(), ms)
    }
    xhr.upload.onload = () => {
      bodySent = true
      watch(UPLOAD_RESPONSE_MS)
    }
    xhr.upload.onprogress = (event) => {
      if (!bodySent) watch()
      if (event.lengthComputable && event.total > 0) onProgress?.(event.loaded / event.total)
    }
    xhr.onerror = () => {
      clearTimeout(stall)
      reject(new UploadError(0))
    }
    xhr.onabort = () => {
      clearTimeout(stall)
      reject(new UploadError(0))
    }
    xhr.onload = () => {
      clearTimeout(stall)
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as T)
        } catch {
          reject(new UploadError(xhr.status))
        }
        return
      }
      if (xhr.status === 401) reportUnauthorized(path)
      const retry = Number.parseInt(xhr.getResponseHeader('Retry-After') ?? '', 10)
      reject(new UploadError(xhr.status, Number.isFinite(retry) ? retry : null, errorCode(xhr.responseText)))
    }
    const body = new FormData()
    body.append('file', file)
    watch()
    xhr.send(body)
  })
}

export function uploadPhoto(tripId: string, dayId: string, file: File, onProgress?: (fraction: number) => void, userId?: string) {
  return uploadFile<JournalPhoto>(`/trips/${tripId}/days/${dayId}/photos`, file, onProgress, userId)
}

export function uploadTrack(tripId: string, dayId: string, file: File, onProgress?: (fraction: number) => void, userId?: string) {
  return uploadFile<JournalTrack>(`/trips/${tripId}/days/${dayId}/track`, file, onProgress, userId)
}

export const CAPTION_MAX = 500

export function setCaption(tripId: string, photoId: string, caption: string | null): Promise<JournalPhoto> {
  return apiFetch<JournalPhoto>(`/trips/${tripId}/photos/${photoId}`, { method: 'PATCH', body: JSON.stringify({ caption }) })
}

export function deletePhoto(tripId: string, photoId: string): Promise<void> {
  return apiFetch<void>(`/trips/${tripId}/photos/${photoId}`, { method: 'DELETE' })
}

export const trackDaysKey = (tripId: string) => ['journal', 'track-days', tripId] as const

/** Ids of the days that have a track (GET .../track-days); tracks are only fetched for these. */
export async function fetchTrackDays(tripId: string): Promise<string[]> {
  return (await apiFetch<{ day_ids: string[] }>(`/trips/${tripId}/track-days`)).day_ids
}
