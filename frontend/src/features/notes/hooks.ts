import { db } from '../../shared/offline/db'
import { useLive } from '../../shared/offline/useLive'
import { readNote, type NoteTarget, type PrivateNoteRow } from './local'

/** My note of the target from the local store (works offline); undefined until loaded, null when none. */
export function usePrivateNote(tripId: string, target: NoteTarget): PrivateNoteRow | null | undefined {
  const id = target.kind === 'trip' ? '' : target.id
  return useLive(() => readNote(db, tripId, target), [tripId, target.kind, id])
}
