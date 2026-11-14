import { apiFetch, ApiError } from '../../shared/api/apiFetch'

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
