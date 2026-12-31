import type { Bbox, Lodging, PlaceBrief, Stay, Trip } from './api'

const KM_PER_DEG = 111.32
/** A place box whose longer side is over this is an admin area (Hamburg incl. the North Sea, Beijing), not the city. */
const MAX_CITY_KM = 60
/** Half the side of the area framed around the centre of an oversized box. */
const CITY_HALF_KM = 20

/**
 * The box to frame for a city place: its own box when city-sized, else (too wide, an admin area) a city-sized
 * area around its point. No box gives null. A box crossing the antimeridian is returned as is.
 */
export function cityBox(box: Bbox | null | undefined, longitude: number, latitude: number): Bbox | null {
  if (!box) return null
  const [west, south, east, north] = box
  if (west > east) return box
  const midLat = (south + north) / 2
  const widthKm = (east - west) * KM_PER_DEG * Math.max(Math.cos((midLat * Math.PI) / 180), 0.01)
  if (Math.max(widthKm, (north - south) * KM_PER_DEG) <= MAX_CITY_KM) return box
  const dLat = CITY_HALF_KM / KM_PER_DEG
  const dLng = dLat / Math.max(Math.cos((latitude * Math.PI) / 180), 0.01)
  return [longitude - dLng, Math.max(latitude - dLat, -90), longitude + dLng, Math.min(latitude + dLat, 90)]
}

const placeBox = (p: PlaceBrief) => cityBox(p.bbox, p.longitude, p.latitude)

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
  if (stays.length === 0) return destination ? placeBox(destination) : null
  const selected = selectedDayId ? stays.find((s) => s.days.some((d) => d.id === selectedDayId)) : undefined
  if (selected) return placeBox(selected.place)
  const boxes = stays.map((s): Bbox => placeBox(s.place) ?? [s.place.longitude, s.place.latitude, s.place.longitude, s.place.latitude])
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
  if (extra.length === 0 && placeBox(stay.place)) return placeBox(stay.place)
  const points = [stay.place, ...extra]
  const lngs = points.map((p) => p.longitude)
  const lats = points.map((p) => p.latitude)
  return [Math.min(...lngs), Math.min(...lats), Math.max(...lngs), Math.max(...lats)]
}
