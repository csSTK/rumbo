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
