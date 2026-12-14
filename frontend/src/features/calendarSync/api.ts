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
}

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
