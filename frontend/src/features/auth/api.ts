import { queryOptions } from '@tanstack/react-query'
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
    const first = client.getQueryData(['auth', 'me']) === undefined
    let user: CurrentUser
    try {
      user = await apiFetch<CurrentUser>('/auth/me')
      await rememberMe(user)
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.status === 401 || error.status === 403) await db.meta.delete(META_KEY)
        throw error
      }
      const userId = client.getQueryData<{ id: string }>(['auth', 'me'])?.id ?? (await db.getMeta<string>(USER_KEY))
      const stored = await db.getMeta<StoredUser>(META_KEY)
      if (!stored || !userId || stored.userId !== userId) throw error
      user = stored.settings
    }
    // The saved theme follows the account to new devices; only the first load of a session applies it,
    // so a later refetch can never revert a theme the user just picked.
    if (first && isTheme(user.theme)) applyTheme(user.theme)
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
