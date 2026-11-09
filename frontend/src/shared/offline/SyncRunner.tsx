import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useSyncExternalStore } from 'react'
import { meQuery, type SessionUser } from '../../features/auth/api'
import { clearOfflineTiles } from '../../features/map/offlineTiles'
import { startAttachmentSync, stopAttachmentSync } from './attachments'
import { db } from './db'
import { syncEngine } from './instance'

const USER_KEY = 'userId'

/**
 * Runs the sync engine for the signed-in user. The local database belongs to one user: it is
 * wiped when a different user signs in and when the session ends.
 */
export function SyncRunner() {
  const client = useQueryClient()
  // Read the cache (not an observer): sign-out removes the query, which an observer would miss.
  const userId = useSyncExternalStore(
    (notify) => client.getQueryCache().subscribe(notify),
    () => client.getQueryData<SessionUser>(meQuery.queryKey)?.id,
  )
  const previous = useRef<string | undefined>(undefined)

  useEffect(() => {
    let cancelled = false
    if (userId === undefined) {
      if (previous.current !== undefined) {
        void Promise.all([syncEngine.stop(), stopAttachmentSync()]).then(async () => {
          await Promise.all([db.clearAll(), clearOfflineTiles()])
          client.clear()
        })
      }
      previous.current = undefined
      return
    }
    // The query cache lives in memory, so after a page load it cannot hold another user's data;
    // only a user change within this session leaves stale queries behind.
    const switched = previous.current !== undefined && previous.current !== userId
    previous.current = userId
    void (async () => {
      await Promise.all([syncEngine.stop(), stopAttachmentSync()]) // a run for the previous user must not write after the wipe
      if (cancelled) return
      if ((await db.getMeta<string>(USER_KEY)) !== userId) {
        await Promise.all([db.clearAll(), clearOfflineTiles()])
        await db.setMeta(USER_KEY, userId)
      }
      if (switched) {
        // Drop the previous user's cached data, but keep the session query just filled.
        client.removeQueries({ predicate: (q) => q.queryKey[0] !== meQuery.queryKey[0] })
      }
      if (!cancelled) {
        syncEngine.start()
        startAttachmentSync()
      }
    })()
    return () => {
      cancelled = true
    }
  }, [userId, client])

  // Opened while offline: the session was unknown, so the engine never started. Look again once online.
  useEffect(() => {
    if (userId !== undefined) return
    const onOnline = () => void client.fetchQuery(meQuery).catch(() => undefined)
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
  }, [userId, client])

  useEffect(() => () => void Promise.all([syncEngine.stop(), stopAttachmentSync()]), [])

  return null
}
