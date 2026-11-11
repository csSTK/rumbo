import type { TFunction } from 'i18next'
import type { Trip } from '../trips/api'

export type Countdown = { kind: 'days'; days: number } | { kind: 'today' } | { kind: 'ongoing' }

export interface TripGroups {
  /** Nearest trip whose end date is today or later (ongoing trips included). */
  next: Trip | null
  /** The other upcoming trips by start date, then trips without dates. */
  later: Trip[]
  /** Trips that ended before today, most recent first. */
  past: Trip[]
}

/** Local calendar date as YYYY-MM-DD (trip dates are plain dates, no time zone). */
export function localIsoDate(d: Date): string {
  const month = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${month}-${day}`
}

const DAY_MS = 86_400_000

function dayNumber(iso: string): number {
  return Math.round(Date.parse(`${iso}T00:00:00Z`) / DAY_MS)
}

const endOf = (t: Trip): string | null => t.end_date ?? t.start_date

/** Split trips into Next up, Later and Past relative to `today` (YYYY-MM-DD). */
export function groupTrips(trips: Trip[], today: string): TripGroups {
  const upcoming: Trip[] = []
  const undated: Trip[] = []
  const past: Trip[] = []
  for (const t of trips) {
    const end = endOf(t)
    if (!t.start_date || !end) undated.push(t)
    else if (end < today) past.push(t)
    else upcoming.push(t)
  }
  upcoming.sort((a, b) => (a.start_date as string).localeCompare(b.start_date as string))
  past.sort((a, b) => (endOf(b) as string).localeCompare(endOf(a) as string))
  const [next = null, ...rest] = upcoming
  return { next, later: [...rest, ...undated], past }
}

/** Days until the trip starts, "today" on its first day, "ongoing" after; null without dates. */
export function countdown(trip: Trip, today: string): Countdown | null {
  if (!trip.start_date) return null
  if (trip.start_date > today) return { kind: 'days', days: dayNumber(trip.start_date) - dayNumber(today) }
  if (trip.start_date === today) return { kind: 'today' }
  return { kind: 'ongoing' }
}

export function countdownLabel(c: Countdown, t: TFunction<'home'>): string {
  if (c.kind === 'today') return t('countdown.today')
  if (c.kind === 'ongoing') return t('countdown.ongoing')
  return t('countdown.days', { count: c.days })
}
