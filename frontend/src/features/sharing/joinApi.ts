import { queryOptions } from '@tanstack/react-query'
import { apiFetch } from '../../shared/api/apiFetch'
import type { Role } from '../trips/members/api'

/** What the invite link shows before joining: the trip card only, never ids or member lists. */
export interface JoinPreview {
  trip_title: string
  owner_name: string | null
  role: Role
  start_date: string | null
  end_date: string | null
  /** Null without a session. */
  already_member: boolean | null
}

export interface JoinResult {
  trip_id: string
  joined: boolean
}

export function joinPreviewQuery(token: string) {
  return queryOptions({
    queryKey: ['join', 'preview', token],
    queryFn: () => apiFetch<JoinPreview>(`/join/${encodeURIComponent(token)}`),
    retry: false,
    // A link's answer can change (revoked, joined): never show a stale one.
    gcTime: 0,
  })
}

/** Joins the trip (idempotent for members). The only call that changes anything. */
export function joinTrip(token: string): Promise<JoinResult> {
  return apiFetch<JoinResult>(`/join/${encodeURIComponent(token)}`, { method: 'POST' })
}
