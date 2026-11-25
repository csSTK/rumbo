import { useQuery } from '@tanstack/react-query'
import { useEffect } from 'react'
import { db } from '../../../shared/offline/db'
import { useLive } from '../../../shared/offline/useLive'
import { useOnlineStatus } from '../../../shared/offline/useOnlineStatus'
import { type Member, membersQuery } from './api'

export const membersKey = (tripId: string) => `members:${tripId}`

/**
 * Fetches a trip's member list while online and keeps the last known list on the device (Dexie
 * meta), so offline screens (participation, travellers) have it without having opened a day first.
 * Mounted once per trip by TripShell.
 */
export function useStoreMembers(tripId: string): Member[] | undefined {
  const online = useOnlineStatus()
  const fetched = useQuery({ ...membersQuery(tripId), enabled: online }).data
  useEffect(() => {
    if (fetched) void db.setMeta(membersKey(tripId), fetched)
  }, [fetched, tripId])
  return fetched
}

/** Renders nothing; only runs `useStoreMembers`. */
export function StoredMembersSync({ tripId }: { tripId: string }) {
  useStoreMembers(tripId)
  return null
}

/** The member list from the device (written by `useStoreMembers`); undefined until read or never stored. */
export function useStoredMembers(tripId: string): Member[] | undefined {
  return useLive(() => db.getMeta<Member[]>(membersKey(tripId)), [tripId])
}
