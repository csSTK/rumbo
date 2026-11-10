import type { QueryClient } from '@tanstack/react-query'
import { meQuery } from '../features/auth/api'
import { onUnauthorized } from '../shared/api/unauthorized'
import { wipeLocalData } from '../shared/offline/wipe'

/**
 * A 401 from any API call mid-session: ask /auth/me whether the session is really gone (a 401
 * elsewhere may be something else), and if so wipe the local data (SyncRunner does too; the wipe is
 * shared) and go to sign-in. The login page and /auth/* never start this, so it cannot loop.
 */
export function installSessionExpiry(client: QueryClient, navigate: (opts: { to: '/login' }) => void): () => void {
  let checking = false
  return onUnauthorized(() => {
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
}
