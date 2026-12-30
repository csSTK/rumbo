import { planarBbox } from '../map/fitBounds'
import type { Bbox, Lodging, PlaceBrief, Stay, Trip } from './api'

/**
 * The area a city trip's map shows while it has no stops: the bbox of the selected day's stay, else the
 * union of all stays' boxes (a stay without a box, or with one that crosses the antimeridian, contributes its point),
 * else of the trip destination. A place without a usable bbox gives null, so the map keeps its point-based view. Only city
 * trips; other styles never fit to a city.
 */
export function cityFitBbox(
  style: Trip['travel_style'],
  stays: Stay[],
  selectedDayId: string | null,
  destination: PlaceBrief | null,
): Bbox | null {
  if (style !== 'city_trip') return null
  if (stays.length === 0) return planarBbox(destination?.bbox)
  const selected = selectedDayId ? stays.find((s) => s.days.some((d) => d.id === selectedDayId)) : undefined
  if (selected) return planarBbox(selected.place.bbox)
  const boxes = stays.map((s): Bbox => planarBbox(s.place.bbox) ?? [s.place.longitude, s.place.latitude, s.place.longitude, s.place.latitude])
  return [
    Math.min(...boxes.map((b) => b[0])),
    Math.min(...boxes.map((b) => b[1])),
    Math.max(...boxes.map((b) => b[2])),
    Math.max(...boxes.map((b) => b[3])),
  ]
}

/**
 * The area of the unfolded city while no day is open (any travel style): its stay place, stops and lodgings; a city with
 * nothing but its place gets that place's box. None when no city is open, a day is open or the city is gone.
 */
export function openCityBbox(
  openStayId: string | null,
  selectedDayId: string | null,
  stays: Stay[],
  lodgings: Lodging[],
): Bbox | null {
  const stay = openStayId && !selectedDayId ? stays.find((s) => s.id === openStayId) : undefined
  if (!stay) return null
  const extra = [
    ...stay.days.flatMap((d) => d.stops.map((s) => s.place)),
    ...lodgings.filter((l) => l.days[0]?.stay_id === stay.id).map((l) => l.place),
  ]
  const stayBox = planarBbox(stay.place.bbox)
  if (extra.length === 0 && stayBox) return stayBox
  const points = [stay.place, ...extra]
  const lngs = points.map((p) => p.longitude)
  const lats = points.map((p) => p.latitude)
  return [Math.min(...lngs), Math.min(...lats), Math.max(...lngs), Math.max(...lats)]
}
