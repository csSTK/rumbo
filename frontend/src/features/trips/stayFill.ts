/**
 * Where a new stay's days go when the trip already has days without a stay. Pure; the same rule as the
 * backend `stays_service.create_stay` with `fill_stayless` (rumbo-94x.2.1): the stay takes the first
 * `nights` days of the earliest run of consecutive days that have no stay and are no travel days (a
 * transport booking covers them); only nights beyond that run add days. Only dated trips fill.
 */

export interface FillDay {
  id: string
  stay_id: string | null
}

export interface FillPlan {
  /** Ids of the existing days the new stay takes over, in day order (empty = append all nights as new days). */
  fill: string[]
  /** The new stay's position among `stays` when it fills, else null (the caller's position applies). */
  position: number | null
}

/**
 * `days` are the live days in day order, `stays` the live stay ids in stay order, `travel` the ids of days
 * with transport. A day of a stay is never taken.
 */
export function planStayFill(input: {
  days: FillDay[]
  stays: string[]
  nights: number
  dated: boolean
  travel: ReadonlySet<string>
}): FillPlan {
  const { days, stays, nights, dated, travel } = input
  const none: FillPlan = { fill: [], position: null }
  if (!dated || days.every((d) => d.stay_id !== null)) return none
  let run: FillDay[] = []
  for (const day of days) {
    if (day.stay_id === null && !travel.has(day.id)) run.push(day)
    else if (run.length > 0) break
  }
  run = run.slice(0, nights)
  if (run.length === 0) return none
  const first = days.findIndex((d) => d.id === run[0].id)
  const before = new Set(days.slice(0, first).map((d) => d.stay_id).filter((s) => s !== null))
  let last = -1
  stays.forEach((id, i) => {
    if (before.has(id)) last = i
  })
  return { fill: run.map((d) => d.id), position: last + 1 }
}

/**
 * Days a stay takes over when its nights go up (dated trips): the days without a stay and no travel day
 * that directly follow `index` (where its new days would go), at most `count`. Same rule as the backend
 * `stays_service._set_nights`. `days` are the live days in order.
 */
export function planNightsFill(input: {
  days: FillDay[]
  index: number
  count: number
  dated: boolean
  travel: ReadonlySet<string>
}): string[] {
  const { days, index, count, dated, travel } = input
  if (!dated) return []
  const taken: string[] = []
  for (const day of days.slice(index)) {
    if (day.stay_id !== null || travel.has(day.id) || taken.length === count) break
    taken.push(day.id)
  }
  return taken
}
