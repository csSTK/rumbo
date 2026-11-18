import type { QueryClient } from '@tanstack/react-query'
import { redirect } from '@tanstack/react-router'
import { ApiError } from '../../shared/api/apiFetch'
import { whenWiped } from '../../shared/offline/wipe'
import { rememberReturnTo } from '../sharing/returnTo'
import { meQuery, type CurrentUser } from './api'

/**
 * The current user, or null when signed out (401). Any other failure (offline, server down)
 * is treated as "unknown" and returns undefined so the offline-capable app stays usable.
 */
async function currentUser(client: QueryClient): Promise<CurrentUser | null | undefined> {
  try {
    const user = await client.fetchQuery(meQuery)
    await whenWiped() // a 401 elsewhere may have started a wipe; no screen before it is done
    return user
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      await whenWiped() // the local data is gone before the login screen shows
      return null
    }
    return undefined
  }
}

/**
 * Route guard: signed-out visitors go to the sign-in screen; the path they wanted is remembered
 * (validated same-origin app paths only) so sign-in returns there.
 */
export async function requireSession(client: QueryClient, location?: { pathname: string; search?: unknown }): Promise<void> {
  if ((await currentUser(client)) === null) {
    if (location) rememberReturnTo(location.pathname, location.search)
    throw redirect({ to: '/login' })
  }
}

/** Route guard for /login: a signed-in user goes on to the trip list. */
export async function redirectIfSignedIn(client: QueryClient): Promise<void> {
  if (await currentUser(client)) throw redirect({ to: '/' })
}
