import type { QueryClient } from '@tanstack/react-query'
import { meQuery } from '../features/auth/api'
import { onUnauthorized } from '../shared/api/unauthorized'
import { onStaleStore } from '../shared/offline/userKey'
import { wipeLocalData } from '../shared/offline/wipe'

/**
 * A 401 from any API call mid-session: ask /auth/me whether the session is really gone (a 401
 * elsewhere may be something else), and if so wipe the local data (SyncRunner does too; the wipe is
 * shared) and go to sign-in. The login page and /auth/* never start this, so it cannot loop.
 *
 * A tab whose user signed out or was replaced in another tab (a refused write or sync) goes to sign-in by
 * a full load: nothing is wiped (the store may be the new user's) and nothing stale stays in memory. With
 * another user signed in, the sign-in page moves on to their trips.
 */
export function installSessionExpiry(
  client: QueryClient,
  navigate: (opts: { to: '/login' }) => void,
  leave: () => void = () => window.location.replace('/login'),
): () => void {
  let checking = false
  let left = false
  const offStale = onStaleStore(() => {
    if (left || window.location.pathname.startsWith('/login')) return
    left = true
    leave()
  })
  const offUnauthorized = onUnauthorized(() => {
    if (checking || window.location.pathname === '/login') return
    checking = true
    void (async () => {
      try {
        await client.fetchQuery({ ...meQuery, staleTime: 0 })
      } catch (error) {
        if ((error as { status?: number }).status !== 401) return // offline or server trouble: stay
        await wipeLocalData().catch(() => undefined)
        client.removeQueries({ predicate: (q) => q.queryKey[0] !== meQuery.queryKey[0] })
        navigate({ to: '/login' })
      } finally {
        checking = false
      }
    })()
  })
  return () => {
    offStale()
    offUnauthorized()
  }
}
