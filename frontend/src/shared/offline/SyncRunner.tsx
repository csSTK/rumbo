import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ApiError } from '../api/apiFetch'
import { meQuery, type CurrentUser } from '../../features/auth/api'
import { startAttachmentSync, stopAttachmentSync } from './attachments'
import { db } from './db'
import { startBackgroundSync } from '../native/backgroundSync'
import { USER_KEY } from './userKey'
import { syncEngine } from './instance'
import { whenWiped, wipeLocalData } from './wipe'

export { USER_KEY }

/**
 * Runs the sync engine for the signed-in user. The local database belongs to one user: it is
 * wiped when a different user signs in and when the session ends.
 */
export function SyncRunner() {
  const client = useQueryClient()
  // Read the cache (not an observer): sign-out removes the query, which an observer would miss.
  const userId = useSyncExternalStore(
    (notify) => client.getQueryCache().subscribe(notify),
    () => client.getQueryData<CurrentUser>(meQuery.queryKey)?.id,
  )
  const previous = useRef<string | undefined>(undefined)
  // Counts sign-ins of the same user after a 401 in this tab: the user id does not change then (the `me`
  // query keeps its data), but the wiped store has to be claimed and sync started again.
  const [claim, setClaim] = useState(0)
  const sessionEnded = useRef(false)
  // Every stop/wipe/start step joins this chain, so a slow sign-out wipe can never run after (or
  // during) the next sign-in. Extend the sign-out wipe by adding steps to the sign-out `enqueue` callback in the effect below.
  const chain = useRef<Promise<void>>(Promise.resolve())
  const enqueue = (step: () => Promise<void>) => {
    chain.current = chain.current.then(step).catch(() => {
      // Keep the chain running, but make a failed stop/wipe visible (no user data in the message).
      console.error('Offline sync step failed')
    })
  }

  // The server says there is no session (401 from /auth/me, e.g. the first look after an offline
  // cold start with an expired session): treat it like sign-out, even without a previous user ref.
  // Stop the engines first (waits for a run in flight) so nothing writes after the wipe, then clear
  // everything the store holds (outbox, documents, tickets, tiles) and the previous user's queries.
  useEffect(
    () =>
      client.getQueryCache().subscribe((event) => {
        if (event.type !== 'updated') return
        if (event.query.queryKey[0] !== meQuery.queryKey[0] || event.query.queryKey[1] !== meQuery.queryKey[1]) return
        if (event.action.type === 'success' && !event.action.manual && sessionEnded.current) {
          sessionEnded.current = false
          if ((event.query.state.data as CurrentUser).id === previous.current) setClaim((n) => n + 1)
        }
        if (event.action.type !== 'error') return
        const error = event.action.error
        if (!(error instanceof ApiError) || error.status !== 401) return
        sessionEnded.current = true
        client.removeQueries({ predicate: (q) => q.queryKey[0] !== meQuery.queryKey[0] })
        void wipeLocalData().catch(() => undefined)
      }),
    [client],
  )

  useEffect(() => {
    let cancelled = false
    let stopBackground: (() => Promise<void>) | undefined
    if (userId === undefined) {
      if (previous.current !== undefined) {
        enqueue(async () => {
          await wipeLocalData()
          // A new sign-in may have queued up meanwhile; its session query must survive.
          if (previous.current === undefined) client.clear()
          else client.removeQueries({ predicate: (q) => q.queryKey[0] !== meQuery.queryKey[0] })
        })
      }
      previous.current = undefined
      return
    }
    // The query cache lives in memory, so after a page load it cannot hold another user's data;
    // only a user change within this session leaves stale queries behind.
    const switched = previous.current !== undefined && previous.current !== userId
    previous.current = userId
    enqueue(async () => {
      await whenWiped() // a pending 401 wipe must finish before this user's data is checked or written
      if (cancelled) return
      await Promise.all([syncEngine.stop(), stopAttachmentSync()]) // a run for the previous user must not write after the wipe
      if (cancelled) return
      if ((await db.getMeta<string>(USER_KEY)) !== userId) {
        // Same wipe as sign-out: Dexie, tiles, photo thumbnails, upload store (engines are already stopped).
        await wipeLocalData()
        await db.setMeta(USER_KEY, userId)
      }
      if (switched) {
        // Drop the previous user's cached data, but keep the session query just filled.
        client.removeQueries({ predicate: (q) => q.queryKey[0] !== meQuery.queryKey[0] })
      }
      if (!cancelled) {
        syncEngine.start()
        startAttachmentSync()
        // Native app: the OS may wake the app in the background for one sync of the same engine. Registered only here,
        // after the wipe and user check, so a wake can never push another user's outbox; nothing on the web or shell origin.
        stopBackground = await startBackgroundSync({ engine: syncEngine, isSignedIn: () => !cancelled }).catch(() => undefined) // a failing plugin must never affect the foreground sync
        if (cancelled) await stopBackground?.().catch(() => undefined)
      }
    })
    return () => {
      cancelled = true
      void stopBackground?.().catch(() => undefined)
    }
  }, [userId, claim, client])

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
