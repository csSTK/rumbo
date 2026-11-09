import { queryOptions } from '@tanstack/react-query'
import { apiFetch } from '../../shared/api/apiFetch'

export interface SessionUser {
  id: string
  email: string
  display_name: string | null
}

/** The signed-in user; rejects with ApiError 401 when there is no session. */
export const meQuery = queryOptions({
  queryKey: ['auth', 'me'],
  queryFn: () => apiFetch<SessionUser>('/auth/me'),
  retry: false,
  staleTime: 60_000,
})

/** Ask the backend to mail a sign-in link (always 202, whether or not the address is known). */
export function requestLink(email: string): Promise<void> {
  return apiFetch<void>('/auth/link', { method: 'POST', body: JSON.stringify({ email }) })
}

export interface AuthConfig {
  dev_login: boolean
}

/** Public sign-in options; dev_login is true only on a local backend with RUMBO_DEV_LOGIN. */
export function fetchAuthConfig(): Promise<AuthConfig> {
  return apiFetch<AuthConfig>('/auth/config')
}

/** Dev only: sign in with any email, no magic link (404 unless the backend enables it). */
export function devLogin(email: string): Promise<void> {
  return apiFetch<void>('/auth/dev-login', { method: 'POST', body: JSON.stringify({ email }) })
}

export function logout(): Promise<void> {
  return apiFetch<void>('/auth/logout', { method: 'POST' })
}
