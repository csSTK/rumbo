import { sunTimes, type SunTimes } from '../../../shared/sun/sunTimes'
import type { Day, PlaceBrief, Stay, Trip } from '../api'
import { dateOfPosition } from '../day/transportDefaults'

export interface DaySun {
  place: PlaceBrief
  /** IANA zone of the place; undefined = device zone. */
  zone: string | undefined
  /** The day's calendar date, YYYY-MM-DD. */
  date: string
  sun: SunTimes
}

/**
 * Sunrise and sunset of a day, from the local store only. The place is the day's stay, else the day's
 * last stop, else the trip destination (the search anchor in DaySheet prefers the last stop instead: it
 * answers "where is the traveller now", this "where does the day happen"). Null without a trip start
 * date or without any place.
 */
export function daySun(
  trip: Pick<Trip, 'start_date' | 'destination'>,
  day: Pick<Day, 'position' | 'stay_id' | 'stops'>,
  stays: Pick<Stay, 'id' | 'place'>[],
): DaySun | null {
  const date = dateOfPosition(trip.start_date, day.position)
  if (!date) return null
  const stay = day.stay_id ? stays.find((s) => s.id === day.stay_id) : undefined
  const place = stay?.place ?? day.stops[day.stops.length - 1]?.place ?? trip.destination
  if (!place) return null
  const zone = place.timezone ?? undefined
  return { place, zone, date, sun: sunTimes(place.latitude, place.longitude, date, zone ?? '') }
}
