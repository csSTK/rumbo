import { queryOptions } from '@tanstack/react-query'
import { apiFetch } from '../../shared/api/apiFetch'

export interface CalendarFeedStatus {
  active: boolean
  created_at: string | null
}

export interface CalendarFeedCreated {
  /** Shown once: the server keeps only a hash of the token. */
  url: string
  created_at: string
}

export const calendarFeedKey = (tripId: string) => ['calendar-feed', tripId] as const

export const calendarFeedQuery = (tripId: string) =>
  queryOptions({
    queryKey: calendarFeedKey(tripId),
    queryFn: () => apiFetch<CalendarFeedStatus>(`/trips/${tripId}/calendar-feed`),
  })

/** Creates the caller's feed, or rotates it when one exists (the old URL stops working). */
export const createCalendarFeed = (tripId: string) =>
  apiFetch<CalendarFeedCreated>(`/trips/${tripId}/calendar-feed`, { method: 'POST' })

export const revokeCalendarFeed = (tripId: string) =>
  apiFetch<void>(`/trips/${tripId}/calendar-feed`, { method: 'DELETE' })

/** The same URL for calendar apps: http(s):// becomes webcal://. */
export const webcalUrl = (url: string): string => url.replace(/^https?:\/\//i, 'webcal://')

export const isHttps = (url: string): boolean => /^https:\/\//i.test(url)
