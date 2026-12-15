import type { Issue, TravelStyle } from '../trips/api'

/** What the starter picker knows about the trip; all of it comes from data the app already holds. */
export interface StarterInput {
  style: TravelStyle
  /** Cached feasibility issues (empty when none are cached). */
  issues: Issue[]
  /** The open day (id and 1-based number), when one is open. */
  openDay?: { id: string; number: number }
  /** Days with their 1-based number, in trip order; used to find the next problem day. */
  days: { id: string; number: number; sleepsSomewhere: boolean }[]
  budgetSet: boolean
  bookingsToday: number
}

/** A suggested prompt: the `assistant:starters.<key>` text is both label and message. */
export interface Starter {
  id: string
  key: string
  params?: { day: number }
}

export const MAX_STARTERS = 4
const MIN_STARTERS = 3
const FALLBACKS = ['checkTrip', 'suggestPlaces', 'busiestDay']

/** Starter prompts for an empty chat: the trip's own problems first, generic ones fill up to three. */
export function pickStarters(input: StarterInput): Starter[] {
  const picked: Starter[] = []
  const add = (starter: Starter) => {
    if (!picked.some((p) => p.id === starter.id)) picked.push(starter)
  }
  const numberOf = (dayId: string | null) => input.days.find((d) => d.id === dayId)?.number
  // The open day's problem wins, else the first problem day in trip order.
  const problem = (codes: Issue['code'][]) => {
    const hits = input.issues.filter((i) => codes.includes(i.code) && numberOf(i.day_id) !== undefined)
    const open = hits.find((i) => i.day_id === input.openDay?.id)
    const first = [...hits].sort((a, b) => numberOf(a.day_id)! - numberOf(b.day_id)!)[0]
    return numberOf((open ?? first)?.day_id ?? null)
  }

  const overfull = problem(['day_overfull'])
  if (overfull) add({ id: 'overfull', key: 'fixOverfull', params: { day: overfull } })
  const drive = problem(['drive_time_exceeded'])
  if (drive) add({ id: 'drive', key: 'shortenDrive', params: { day: drive } })

  if (input.style !== 'city_trip') {
    const flagged = problem(['no_overnight'])
    const open = input.openDay && input.days.find((d) => d.id === input.openDay?.id && !d.sleepsSomewhere)
    if (flagged || open) add({ id: 'lodging', key: input.style === 'road_trip' ? 'lodgingRoad' : 'lodgingBackpacking' })
  }

  const weather = input.openDay && input.issues.some((i) => i.code === 'weather' && i.day_id === input.openDay?.id)
  if (weather && input.openDay) add({ id: 'weather', key: 'weatherDay', params: { day: input.openDay.number } })
  if (input.bookingsToday > 0) add({ id: 'bookings', key: 'bookingsToday' })
  if (input.budgetSet) add({ id: 'budget', key: 'budgetLeft' })

  const specific = picked.slice(0, MAX_STARTERS)
  for (const key of FALLBACKS) {
    if (specific.length >= MIN_STARTERS) break
    specific.push({ id: key, key })
  }
  return specific
}
