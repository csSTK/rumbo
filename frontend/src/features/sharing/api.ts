import { queryOptions } from '@tanstack/react-query'
import { apiFetch } from '../../shared/api/apiFetch'
import type { Trip } from '../trips/api'

export interface ShareLinkStatus {
  active: boolean
  created_at: string | null
  /** Whether the shared page shows the trip origin (start and end). */
  include_origin: boolean
  /** Whether copies of the trip get the saved places (wishlist); the shared page never shows them. */
  include_wishlist: boolean
}

export interface ShareLinkCreated {
  /** Shown once: the server keeps only a hash. */
  token: string
  created_at: string
  include_origin: boolean
  include_wishlist: boolean
}

export interface SharedStop {
  id: string
  position: number
  kind: string
  planned_arrival: string | null
  planned_departure: string | null
  duration_minutes: number | null
  place: { name: string; longitude: number; latitude: number }
}

/** A run of nights at one place: name, coordinates and the night count only. */
export interface SharedStay {
  position: number
  nights: number
  place: SharedPlace
}

export interface SharedDay {
  position: number
  /** The day's calendar date (YYYY-MM-DD); null without a trip start date. */
  date?: string | null
  /** `SharedStay.position` of the stay the day belongs to; null/missing = none. */
  stay_position?: number | null
  title: string | null
  /** Where the group sleeps that night: name and coordinates only. */
  lodging: SharedPlace | null
  stops: SharedStop[]
}

export interface SharedLeg {
  from_stop_id: string
  to_stop_id: string
  mode: string
  distance_m: number
  duration_s: number
  geometry: [number, number][] | null
}

export interface SharedOriginLeg {
  origin_end: 'start' | 'end'
  stop_id: string
  mode: string | null
  distance_m: number | null
  duration_s: number | null
  geometry: [number, number][] | null
}

export interface SharedPlace {
  name: string
  longitude: number
  latitude: number
  bbox?: [number, number, number, number] | null
}

export interface SharedTrip {
  trip: {
    title: string
    start_date: string | null
    end_date: string | null
    travel_style: string
    destination: SharedPlace | null
    /** Only present when the owner opted in on the link. */
    origin?: SharedPlace | null
  }
  stays?: SharedStay[]
  days: SharedDay[]
  legs: SharedLeg[]
  origin_legs?: SharedOriginLeg[]
}

export const shareLinkKey = (tripId: string) => ['trips', tripId, 'share-link'] as const

export const shareLinkQuery = (tripId: string) =>
  queryOptions({
    queryKey: shareLinkKey(tripId),
    queryFn: () => apiFetch<ShareLinkStatus>(`/trips/${tripId}/share-link`),
  })

export const createShareLink = (tripId: string, includeOrigin = false, includeWishlist = false) =>
  apiFetch<ShareLinkCreated>(`/trips/${tripId}/share-link`, {
    method: 'POST',
    body: JSON.stringify({ include_origin: includeOrigin, include_wishlist: includeWishlist }),
  })

export const updateShareLink = (tripId: string, includeOrigin: boolean) =>
  apiFetch<ShareLinkStatus>(`/trips/${tripId}/share-link`, {
    method: 'PATCH',
    body: JSON.stringify({ include_origin: includeOrigin }),
  })

/** Sends only include_wishlist, so a link's origin choice stays as it is. */
export const updateShareLinkWishlist = (tripId: string, includeWishlist: boolean) =>
  apiFetch<ShareLinkStatus>(`/trips/${tripId}/share-link`, {
    method: 'PATCH',
    body: JSON.stringify({ include_wishlist: includeWishlist }),
  })

export const revokeShareLink = (tripId: string) =>
  apiFetch<void>(`/trips/${tripId}/share-link`, { method: 'DELETE' })

/** Public, no session: the token in the URL is the credential. */
export const sharedTripQuery = (token: string) =>
  queryOptions({
    queryKey: ['shared', token],
    queryFn: () => apiFetch<SharedTrip>(`/shared/${encodeURIComponent(token)}`),
    retry: false,
    staleTime: 60_000,
  })

export const copySharedTrip = (token: string, startDate: string) =>
  apiFetch<Trip>(`/shared/${encodeURIComponent(token)}/copy`, {
    method: 'POST',
    body: JSON.stringify({ start_date: startDate }),
  })

export const shareUrl = (token: string) => `${window.location.origin}/shared/${token}`
