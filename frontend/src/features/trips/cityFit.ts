import type { Bbox, PlaceBrief, Stay, Trip } from './api'

/**
 * The area a city trip's map shows while it has no stops: the bbox of the selected day's stay, else of the
 * first stay (multi-city trips have one stay per city), else of the trip destination. A place without a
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
  const ordered = [...stays].sort((a, b) => a.position - b.position)
  const chosen = (selectedDayId && ordered.find((s) => s.days.some((d) => d.id === selectedDayId))) || ordered[0]
  return chosen.place.bbox ?? null
}
