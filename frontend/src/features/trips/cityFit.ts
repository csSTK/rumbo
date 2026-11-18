import type { Bbox, PlaceBrief, Stay, Trip } from './api'

/**
 * The area a city trip's map shows while it has no stops: the bbox of the selected day's stay, else the
 * union of all stays' boxes (a stay without a box contributes its point), else of the trip destination. A place without a
 * bbox gives null, so the map keeps its point-based view. Only city trips; other styles never fit to a city.
 */
export function cityFitBbox(
  style: Trip['travel_style'],
  stays: Stay[],
  selectedDayId: string | null,
  destination: PlaceBrief | null,
): Bbox | null {
  if (style !== 'city_trip') return null
  if (stays.length === 0) return destination?.bbox ?? null
  const selected = selectedDayId ? stays.find((s) => s.days.some((d) => d.id === selectedDayId)) : undefined
  if (selected) return selected.place.bbox ?? null
  const boxes = stays.map((s): Bbox => s.place.bbox ?? [s.place.longitude, s.place.latitude, s.place.longitude, s.place.latitude])
  return [
    Math.min(...boxes.map((b) => b[0])),
    Math.min(...boxes.map((b) => b[1])),
    Math.max(...boxes.map((b) => b[2])),
    Math.max(...boxes.map((b) => b[3])),
  ]
}
