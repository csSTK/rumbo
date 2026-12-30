import { queryOptions } from '@tanstack/react-query'
import { apiFetch } from '../../shared/api/apiFetch'

export type CalendarProvider = 'google' | 'caldav'
export type CalendarAccountStatus = 'active' | 'reconnect_needed' | 'disconnecting'

/** `GET /api/me/calendar-account`: provider, hint and status are null without a connected calendar. */
export interface CalendarAccount {
  provider: CalendarProvider | null
  hint: string | null
  status: CalendarAccountStatus | null
  providers_available: CalendarProvider[]
}

export interface CalDavConnect {
  url: string
  username: string
  password: string
}

export const calendarAccountQuery = queryOptions({
  queryKey: ['calendar-account'],
  queryFn: () => apiFetch<CalendarAccount>('/me/calendar-account'),
})

export function connectCaldav(body: CalDavConnect): Promise<CalendarAccount> {
  return apiFetch<CalendarAccount>('/me/calendar-account/caldav', { method: 'POST', body: JSON.stringify(body) })
}

/** The Google consent URL to send the browser to. */
export async function startGoogle(): Promise<string> {
  const out = await apiFetch<{ authorization_url: string }>('/me/calendar-account/google/start', { method: 'POST' })
  return out.authorization_url
}

export function disconnectCalendar(): Promise<void> {
  return apiFetch<void>('/me/calendar-account', { method: 'DELETE' })
}

/** One calendar of the connected account (`GET /api/me/calendar-account/calendars`). */
export interface CalendarInfo {
  id: string
  name: string
  primary: boolean
  writable: boolean
  timezone: string | null
}

export const calendarListQuery = queryOptions({
  queryKey: ['calendar-account', 'calendars'],
  queryFn: () => apiFetch<CalendarInfo[]>('/me/calendar-account/calendars'),
})

/** `GET /api/trips/{id}/calendar-link`: the caller's own link; the rest is null without one. */
export interface CalendarLink {
  enabled: boolean
  calendar_id: string | null
  calendar_name: string | null
  /** `removing` while the push job still deletes the events of a disabled link. */
  status: 'active' | 'removing' | null
  last_pushed_at: string | null
  last_pulled_at: string | null
  /** Why the sync cannot run (the jobs retry after a growing wait); null when it is fine. */
  error?: CalendarLinkError | null
}

export type CalendarLinkError = 'calendar_gone' | 'provider_error' | 'calendar_read_only'

export const calendarLinkKey = (tripId: string) => ['calendar-link', tripId] as const

export const calendarLinkQuery = (tripId: string) =>
  queryOptions({
    queryKey: calendarLinkKey(tripId),
    queryFn: () => apiFetch<CalendarLink>(`/trips/${tripId}/calendar-link`),
  })

export function enableCalendarLink(tripId: string, calendarId: string): Promise<CalendarLink> {
  return apiFetch<CalendarLink>(`/trips/${tripId}/calendar-link`, {
    method: 'PUT',
    body: JSON.stringify({ calendar_id: calendarId }),
  })
}

export function disableCalendarLink(tripId: string): Promise<void> {
  return apiFetch<void>(`/trips/${tripId}/calendar-link`, { method: 'DELETE' })
}

export type CalendarNoteCode = 'readonly_reverted' | 'other_date_reverted' | 'viewer_reverted'

/** `GET /api/trips/{id}/calendar-link/items`: what the pull job left for me to look at (ids only). */
export interface CalendarItem {
  id: string
  subject_kind: 'day' | 'stop' | 'booking' | 'lodging_in' | 'lodging_out'
  state: 'synced' | 'pending_removal' | 'delete_remote'
  note_code: CalendarNoteCode | null
  note_at: string | null
  day_id: string | null
  stop_id: string | null
  booking_id: string | null
}

export const calendarItemsKey = (tripId: string) => ['calendar-link', tripId, 'items'] as const

export const calendarItemsQuery = (tripId: string) =>
  queryOptions({
    queryKey: calendarItemsKey(tripId),
    queryFn: () => apiFetch<CalendarItem[]>(`/trips/${tripId}/calendar-link/items`),
  })

export type CalendarItemAction = 'confirm' | 'keep' | 'dismiss-note'

export function actOnCalendarItem(tripId: string, itemId: string, action: CalendarItemAction): Promise<void> {
  return apiFetch<void>(`/trips/${tripId}/calendar-link/items/${itemId}/${action}`, { method: 'POST' })
}
