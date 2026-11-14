import { useQuery } from '@tanstack/react-query'
import { db } from '../../shared/offline/db'
import { useLive } from '../../shared/offline/useLive'
import { fetchPhotos, fetchTrack, photosKey, trackKey, type JournalEntry, type JournalPhoto, type JournalTrack } from './api'
import { readEntries } from './local'

/** The day's entries from the local store (works offline). */
export function useJournalEntries(dayId: string): JournalEntry[] | undefined {
  return useLive(() => readEntries(db, dayId), [dayId])
}

/** Photos need a connection: a plain query, no offline copy (thumbnails come from the service worker cache). */
export function useDayPhotos(tripId: string, dayId: string) {
  return useQuery<JournalPhoto[]>({ queryKey: photosKey(tripId, dayId), queryFn: () => fetchPhotos(tripId, dayId) })
}

export function useDayTrack(tripId: string, dayId: string) {
  return useQuery<JournalTrack | null>({ queryKey: trackKey(tripId, dayId), queryFn: () => fetchTrack(tripId, dayId) })
}
