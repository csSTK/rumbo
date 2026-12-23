import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { db } from '../../shared/offline/db'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { meQuery } from '../auth/api'
import { documentsQuery } from './api'

/**
 * On app start (and when the connection returns) loads the document list if this device keeps
 * copies, which drops those deleted elsewhere (see documentsQuery). Observes the cached me query
 * only, so anonymous pages make no request.
 */
export function PruneDocumentCopies() {
  const client = useQueryClient()
  const online = useOnlineStatus()
  const userId = useQuery({ ...meQuery, enabled: false }).data?.id

  useEffect(() => {
    if (!userId || !online) return
    void (async () => {
      if ((await db.document_files.count()) === 0) return
      await client.fetchQuery({ ...documentsQuery, staleTime: 0 })
    })().catch(() => undefined) // offline or server trouble: the copies stay
  }, [userId, online, client])

  return null
}
