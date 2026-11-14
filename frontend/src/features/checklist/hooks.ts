import { db } from '../../shared/offline/db'
import { useLive } from '../../shared/offline/useLive'
import type { ChecklistItem } from './api'
import { readChecklist } from './local'

export function useChecklist(tripId: string): ChecklistItem[] | undefined {
  return useLive(() => readChecklist(db, tripId), [tripId])
}
