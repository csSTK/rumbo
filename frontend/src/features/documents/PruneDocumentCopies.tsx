import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import { db } from '../../shared/offline/db'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { meQuery } from '../auth/api'
import { documentsQuery } from './api'

const RELOAD_AFTER_MS = 5 * 60_000

/**
 * On app start, when the connection returns and when the app becomes visible again (at most every
 * 5 minutes) loads the document list if this device keeps copies, which drops those deleted
 * elsewhere (see documentsQuery). Observes the cached me query only, so anonymous pages make no
 * request.
 */
export function PruneDocumentCopies() {
  const client = useQueryClient()
  const online = useOnlineStatus()
  const userId = useQuery({ ...meQuery, enabled: false }).data?.id
  const lastLoad = useRef(0)

  useEffect(() => {
    if (!userId || !online) return
    const load = () => {
      lastLoad.current = Date.now()
      void (async () => {
        if ((await db.document_files.count()) === 0) return
        await client.fetchQuery({ ...documentsQuery, staleTime: 0 })
      })().catch(() => undefined) // offline or server trouble: the copies stay
    }
    load()
    // A resumed PWA gets no reload or 'online' event, so load again when it becomes visible.
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastLoad.current >= RELOAD_AFTER_MS) load()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [userId, online, client])

  return null
}
