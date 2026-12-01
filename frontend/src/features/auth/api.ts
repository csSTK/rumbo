import { queryOptions, type QueryClient } from '@tanstack/react-query'
import { ApiError, apiFetch } from '../../shared/api/apiFetch'
import { db } from '../../shared/offline/db'
import { USER_KEY } from '../../shared/offline/userKey'
import { applyTheme, isTheme, type Theme } from '../settings/theme'

/** The signed-in user with their settings: the one shape and cache entry for "me". */
export interface CurrentUser {
  id: string
  email: string
  display_name: string
  home_currency: string
  locale: 'de' | 'en'
  theme: Theme
}

const META_KEY = 'settings'

/**
 * The user whose saved theme is applied on this query client. Only a change of user applies the theme
 * again, so a refetch can never revert a theme picked in this session. A 401/403 sets it to null (session
 * ended), so the next user who signs in (or the same user, after changing the theme on another device)
 * gets theirs. A user without a saved theme then gets the system default instead of the previous theme.
 */
const themeOwner = new WeakMap<QueryClient, string | null>()

interface StoredUser {
  userId: string
  settings: CurrentUser
}

/** Keep the offline copy in step with a fetched or saved current user. */
export function rememberMe(user: CurrentUser): Promise<void> {
  return db.setMeta(META_KEY, { userId: user.id, settings: user } satisfies StoredUser)
}

/**
 * The signed-in user; rejects with ApiError 401 when there is no session. Every successful fetch is
 * kept in the Dexie `meta` table together with the user id. Only a network failure (offline) falls
 * back to that copy, and only for the user SyncRunner persisted; any server answer (401, 5xx, ...)
 * is an error and a 401/403 drops the copy.
 */
export const meQuery = queryOptions({
  queryKey: ['auth', 'me'],
  queryFn: async ({ client }): Promise<CurrentUser> => {
    let user: CurrentUser
    try {
      user = await apiFetch<CurrentUser>('/auth/me')
      await rememberMe(user)
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.status === 401 || error.status === 403) {
          await db.meta.delete(META_KEY)
          themeOwner.set(client, null)
        }
        throw error
      }
      const userId = client.getQueryData<{ id: string }>(['auth', 'me'])?.id ?? (await db.getMeta<string>(USER_KEY))
      const stored = await db.getMeta<StoredUser>(META_KEY)
      if (!stored || !userId || stored.userId !== userId) throw error
      user = stored.settings
    }
    // The saved theme follows the account to new devices: apply it when a different user resolves. A
    // user without one gets the system default, unless this is the first user on this client (the device theme stays).
    const previous = themeOwner.get(client)
    if (previous !== user.id) {
      if (isTheme(user.theme)) applyTheme(user.theme)
      else if (previous !== undefined) applyTheme('system')
    }
    themeOwner.set(client, user.id)
    return user
  },
  retry: false,
  staleTime: 60_000,
  networkMode: 'always',
})

/** Ask the backend to mail a sign-in link (always 202, whether or not the address is known). */
export function requestLink(email: string): Promise<void> {
  return apiFetch<void>('/auth/link', { method: 'POST', body: JSON.stringify({ email }) })
}

/** Sign in with the token of a mailed link (400 `invalid_link` when it is unknown, used or expired). */
export function confirmLink(token: string): Promise<void> {
  return apiFetch<void>('/auth/verify', { method: 'POST', body: JSON.stringify({ token }) })
}

export interface AuthConfig {
  dev_login: boolean
  transit_plans: boolean
  transit_sources_url: string
}

/** Public sign-in options; dev_login is true only on a local backend with RUMBO_DEV_LOGIN. */
export function fetchAuthConfig(): Promise<AuthConfig> {
  return apiFetch<AuthConfig>('/auth/config')
}

/** The auth config as a shared query entry (login page and transit availability read the same one). */
export const authConfigQuery = queryOptions({
  queryKey: ['auth', 'config'],
  queryFn: fetchAuthConfig,
  retry: false,
  staleTime: Infinity,
})

/** Dev only: sign in with any email, no magic link (404 unless the backend enables it). */
export function devLogin(email: string): Promise<void> {
  return apiFetch<void>('/auth/dev-login', { method: 'POST', body: JSON.stringify({ email }) })
}

/** Ends every session of the account, this one included. */
export function logoutAll(): Promise<void> {
  return apiFetch<void>('/auth/logout-all', { method: 'POST' })
}

export function logout(): Promise<void> {
  return apiFetch<void>('/auth/logout', { method: 'POST' })
}
