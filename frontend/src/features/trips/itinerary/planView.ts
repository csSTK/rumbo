import { useState } from 'react'

/** How the plan lists the trip: one folded card per city, or every day of every city. */
export type PlanView = 'cities' | 'days'

const key = (tripId: string) => `rumbo:plan-view:${tripId}`

/** The remembered choice of a trip; null when nothing valid is stored or storage is unavailable. */
export function readPlanView(tripId: string): PlanView | null {
  try {
    const value = localStorage.getItem(key(tripId))
    return value === 'cities' || value === 'days' ? value : null
  } catch {
    return null
  }
}

export function writePlanView(tripId: string, view: PlanView): void {
  try {
    localStorage.setItem(key(tripId), view)
  } catch {
    // storage unavailable: the choice just lasts for this screen
  }
}

/**
 * The per-trip Cities / Day by day choice (null: none made yet). It follows `tripId`: the stored choice of the
 * current trip is read whenever the id is known or changes, nothing is written under an empty id, and a choice
 * is also kept for the screen so it works when storage is blocked.
 */
export function usePlanView(tripId: string): [PlanView | null, (view: PlanView) => void] {
  const [chosen, setChosen] = useState<Record<string, PlanView>>({})
  const view = chosen[tripId] ?? (tripId ? readPlanView(tripId) : null)
  return [
    view,
    (next) => {
      setChosen((c) => ({ ...c, [tripId]: next }))
      if (tripId) writePlanView(tripId, next)
    },
  ]
}
