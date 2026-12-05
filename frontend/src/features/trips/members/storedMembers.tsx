import { useQuery } from '@tanstack/react-query'
import { useEffect } from 'react'
import { db } from '../../../shared/offline/db'
import { useLive } from '../../../shared/offline/useLive'
import { useOnlineStatus } from '../../../shared/offline/useOnlineStatus'
import { meQuery } from '../../auth/api'
import { useMyId } from '../../bookings/mine'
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
  // The list is only kept while the trip is on the device: a response that lands after wipeLocalData or after
  // sync dropped the trip must not write other members' names and emails back. The membership row is a
  // dependency, so a list fetched before the row arrived is stored once it does.
  // Only its existence matters: every pull re-puts the row (a new object), which must not rewrite the list.
  const onDevice = useLive(async () => (await db.memberships.get(tripId)) !== undefined, [tripId]) === true
  useEffect(() => {
    if (!fetched || !onDevice) return
    db.transaction('rw', db.memberships, db.meta, async () => {
      if (await db.memberships.get(tripId)) await db.setMeta(membersKey(tripId), fetched)
    }).catch((error: unknown) => {
      // The database is closed while a wipe is under way: nothing to store then. Anything else is a real error.
      if (!(error instanceof Error && error.name === 'DatabaseClosedError')) throw error
    })
  }, [fetched, onDevice, tripId])
  return fetched
}

/**
 * The trip's members: fresh from the network while online (the cache TripShell fills), else the list stored
 * on the device. `enabled: false` skips the fetch (the stored list is still returned).
 */
export function useTripMembers(tripId: string, enabled = true): Member[] | undefined {
  return useTripMembersSource(tripId, enabled).members
}

/** Like `useTripMembers`, plus whether the list may be stale (the stored one, or a cached fetch while offline) rather than fresh from the server. */
export function useTripMembersSource(tripId: string, enabled = true): { members: Member[] | undefined; fromStore: boolean } {
  const online = useOnlineStatus()
  const fetched = useQuery({ ...membersQuery(tripId), enabled: online && enabled }).data
  const stored = useStoredMembers(tripId)
  return { members: fetched ?? stored, fromStore: !online || fetched === undefined }
}

/** The signed-in user's id: from the session cache, else the id kept on the device (offline cold start). */
export function useMeId(): string | undefined {
  const fetched = useQuery(meQuery).data?.id
  const stored = useMyId()
  return fetched ?? stored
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
