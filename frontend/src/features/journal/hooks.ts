import { useMemo } from 'react'
import { useQueries, useQuery } from '@tanstack/react-query'
import { db } from '../../shared/offline/db'
import { useLive } from '../../shared/offline/useLive'
import { fetchPhotos, fetchTrack, fetchTrackDays, photosKey, trackDaysKey, trackKey, type JournalEntry, type JournalPhoto } from './api'
import { readEntries } from './local'

/** The day's entries from the local store (works offline). */
export function useJournalEntries(dayId: string): JournalEntry[] | undefined {
  return useLive(() => readEntries(db, dayId), [dayId])
}

/** Photos need a connection: a plain query, no offline copy (thumbnails come from the service worker cache). */
export function useDayPhotos(tripId: string, dayId: string) {
  return useQuery<JournalPhoto[]>({ queryKey: photosKey(tripId, dayId), queryFn: () => fetchPhotos(tripId, dayId) })
}

/** Ids of the trip's days that have an imported track: one request instead of one per day. */
export function useTrackDays(tripId: string) {
  return useQuery<string[]>({ queryKey: trackDaysKey(tripId), queryFn: () => fetchTrackDays(tripId) })
}

/** The day has a track (or we could not find out, then ask the day itself as before). */
const hasTrack = (days: { data?: string[]; isError: boolean }, dayId: string) => days.isError || (days.data?.includes(dayId) ?? false)

/** The day's tracks (null = none), fetched only for days that have one. `isPending` until all are known. */
export function useDayTracks(tripId: string, dayIds: string[]) {
  const trackDays = useTrackDays(tripId)
  const wanted = dayIds.map((id) => hasTrack(trackDays, id))
  const queries = useQueries({
    queries: dayIds.map((id, i) => ({
      queryKey: trackKey(tripId, id),
      queryFn: () => fetchTrack(tripId, id),
      enabled: wanted[i],
    })),
  })
  return {
    isPending: trackDays.isPending || queries.some((q, i) => wanted[i] && q.isPending),
    isLoading: trackDays.isLoading || queries.some((q) => q.isLoading),
    failureCount: Math.max(trackDays.failureCount, ...queries.map((q) => q.failureCount)),
    data: queries.map((q, i) => (wanted[i] ? (q.data ?? null) : null)),
  }
}

export function useDayTrack(tripId: string, dayId: string) {
  const ids = useMemo(() => [dayId], [dayId])
  const { data, ...rest } = useDayTracks(tripId, ids)
  return { ...rest, data: data[0] }
}
