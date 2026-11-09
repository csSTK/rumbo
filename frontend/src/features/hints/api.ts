import { queryOptions } from '@tanstack/react-query'
import { apiFetch } from '../../shared/api/apiFetch'
import type { Poi } from '../pois/api'

export interface HintLink {
  kind: 'accommodation' | 'transport'
  provider: 'hostelworld' | 'rome2rio' | 'flixbus'
  label: string
  url: string
}

export interface Hints {
  anchor: { name: string; longitude: number; latitude: number } | null
  options: Poi[]
  links: HintLink[]
}

export interface AiHint {
  text: string
  kind: 'accommodation' | 'transport' | 'general'
  url: string | null
}

export interface AiHints {
  ai: boolean
  fallback_reason: 'no_key' | 'limit' | 'error' | null
  hints: AiHint[]
}

export const hintsQuery = (tripId: string, dayId: string) =>
  queryOptions({
    queryKey: ['hints', tripId, dayId],
    queryFn: () => apiFetch<Hints>(`/trips/${tripId}/days/${dayId}/hints`),
    staleTime: 60_000,
    retry: false,
  })

export const fetchAiHints = (tripId: string, dayId: string) =>
  apiFetch<AiHints>(`/trips/${tripId}/days/${dayId}/hints/ai`, { method: 'POST' })

/** Only http(s) URLs are ever rendered as links (server data and LLM output are untrusted). */
export function safeUrl(url: string | null | undefined): string | null {
  if (!url) return null
  try {
    const u = new URL(url)
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null
  } catch {
    return null
  }
}
