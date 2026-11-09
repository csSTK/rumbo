import { useState } from 'react'
import type { PlaceResult } from '../trips/api'
import { MAX_OPTIONS } from './api'

/** Candidates collected from place and POI search for the next vote. */
export function useVoteTray() {
  const [candidates, setCandidates] = useState<PlaceResult[]>([])
  return {
    candidates,
    has: (id: string) => candidates.some((c) => c.id === id),
    add: (place: PlaceResult) =>
      setCandidates((cs) => (cs.length >= MAX_OPTIONS || cs.some((c) => c.id === place.id) ? cs : [...cs, place])),
    remove: (id: string) => setCandidates((cs) => cs.filter((c) => c.id !== id)),
    clear: () => setCandidates([]),
  }
}

export type VoteTray = ReturnType<typeof useVoteTray>
