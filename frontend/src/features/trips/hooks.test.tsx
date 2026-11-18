import { renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { db } from '../../shared/offline/db'
import { enqueueChange } from '../../shared/offline/outbox'
import { useSyncablePendingChanges } from './hooks'

afterEach(async () => {
  await db.outbox.clear()
})

describe('useSyncablePendingChanges', () => {
  it('does not count a stop held back by a quarantined day create', async () => {
    await enqueueChange(db, 'days', 'd1', { trip_id: 't1', date: '2026-12-01' })
    await enqueueChange(db, 'stops', 's1', { day_id: 'd1', name: 'Stop' })
    await enqueueChange(db, 'trips', 't2', { title: 'Other' })
    await db.outbox.update('days:d1', { quarantined: true })
    const { result } = renderHook(() => useSyncablePendingChanges())
    await waitFor(() => expect(result.current).toBe(1)) // only the other trip's create
  })
})
