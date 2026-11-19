import { queryOptions } from '@tanstack/react-query'
import { apiFetch } from '../../shared/api/apiFetch'
import type { Trip } from '../trips/api'

export interface ShareLinkStatus {
  active: boolean
  created_at: string | null
}

export interface ShareLinkCreated {
  /** Shown once: the server keeps only a hash. */
  token: string
  created_at: string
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

export interface SharedDay {
  position: number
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
  }
  days: SharedDay[]
  legs: SharedLeg[]
}

export const shareLinkKey = (tripId: string) => ['trips', tripId, 'share-link'] as const

export const shareLinkQuery = (tripId: string) =>
  queryOptions({
    queryKey: shareLinkKey(tripId),
    queryFn: () => apiFetch<ShareLinkStatus>(`/trips/${tripId}/share-link`),
  })

export const createShareLink = (tripId: string) =>
  apiFetch<ShareLinkCreated>(`/trips/${tripId}/share-link`, { method: 'POST' })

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
