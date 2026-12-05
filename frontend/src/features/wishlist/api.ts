import { apiFetch } from '../../shared/api/apiFetch'
import type { PlaceBrief } from '../trips/api'

/** A saved place on a trip's wishlist as the UI sees it (a row of the synced `wishlist_items` table joined with its place). */
export interface WishlistItem {
  id: string
  version: number
  trip_id: string
  place_id: string
  /** Null when the place row is not in the local store (yet). */
  place: PlaceBrief | null
  /** Free-text address of the place from the local store (null when it has none); the city is derived from it. */
  address?: string | null
  note: string | null
  category: string | null
  /** Server-owned; null after the member left or for a not yet synced item. */
  added_by_user_id: string | null
  position: number
}

export const NOTE_MAX = 2000
export const CATEGORY_MAX = 50
export const MAX_IMPORT_ITEMS = 300

/** Error codes of the import endpoints (the `code` of the ApiError). */
export const IMPORT_ERROR_CODES = [
  'wishlist_import_unsupported_format',
  'wishlist_import_malformed',
  'wishlist_import_empty',
  'wishlist_import_too_many_rows',
  'wishlist_import_too_large',
  'rate_limited',
  'place_quota',
] as const
export type ImportErrorCode = (typeof IMPORT_ERROR_CODES)[number]

export type ImportStatus = 'matched' | 'unmatched' | 'duplicate'

export interface ImportCandidate {
  /** Null for a row that only has coordinates (KML); the commit then creates a place. */
  place_id: string | null
  name: string
  longitude: number
  latitude: number
  address: string | null
}

/** Why a matched row starts unticked: far from the trip area, or a weak name match. */
export type ImportFlag = 'far' | 'unsure'

export interface ImportPreviewRow {
  index: number
  name: string
  note: string | null
  status: ImportStatus
  candidate: ImportCandidate | null
  /** Straight-line km from the trip area; null when unknown. */
  distance_km?: number | null
  flag?: ImportFlag | null
}

/** The preview: rows plus how many new places (coordinate rows) today's quota still allows. */
export interface ImportPreview {
  rows: ImportPreviewRow[]
  place_quota_remaining: number
}

/** One row of the commit: an existing place, or a new place from name and coordinates. */
export type ImportCommitItem =
  | { place_id: string; note?: string | null }
  | { name: string; latitude: number; longitude: number; note?: string | null }

/** The created item as the REST endpoint returns it (the sync pull brings the same rows). */
export interface WishlistItemOut {
  id: string
  trip_id: string
  place_id: string
  place: PlaceBrief
  note: string | null
  category: string | null
  added_by_user_id: string | null
  position: number
  version: number
  created_at: string
}

const base = (tripId: string) => `/trips/${tripId}/wishlist`

/** Uploads a Google Takeout export (CSV or KML) as multipart `file`; nothing is saved. Online only. */
export function importPreview(tripId: string, file: File): Promise<ImportPreview> {
  const body = new FormData()
  body.append('file', file)
  return apiFetch<ImportPreview>(`${base(tripId)}/import/preview`, { method: 'POST', body })
}

/** Saves the picked rows as wishlist items (online only); the caller then pulls so they show up locally. */
export function importCommit(tripId: string, items: ImportCommitItem[]): Promise<WishlistItemOut[]> {
  return apiFetch<WishlistItemOut[]>(`${base(tripId)}/import`, { method: 'POST', body: JSON.stringify({ items }) })
}
