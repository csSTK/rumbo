import type { Bbox } from '../trips/api'
import type { LngLat } from './geodesic'

/**
 * A stored [min_lon, min_lat, max_lon, max_lat] box that fits the plain map, or null without one. A box whose west edge
 * lies east of its east edge crosses the antimeridian; fitting it would frame the whole globe the wrong way, so callers
 * fall back to the points inside it.
 */
export function planarBbox(bbox: Bbox | null | undefined): Bbox | null {
  if (!bbox || bbox[0] > bbox[2]) return null
  return bbox
}

/**
 * The south-west / north-east corners of the smallest box holding `points`, on the narrower side of the globe:
 * points on both sides of the antimeridian (Tokyo and Los Angeles) give west > 0 and east > 180 instead of a box
 * wrapped the long way round. Non-wrapping sets return the plain min/max.
 */
export function lngLatBounds(points: LngLat[]): [LngLat, LngLat] {
  const lats = points.map((p) => p[1])
  const lngs = points.map((p) => p[0]).sort((a, b) => a - b)
  // The widest gap between neighbouring longitudes (the one across the wrap included) is left out of the box.
  let west = lngs[0]
  let east = lngs[lngs.length - 1]
  let widest = 360 - (east - west)
  for (let i = 1; i < lngs.length; i++) {
    const gap = lngs[i] - lngs[i - 1]
    if (gap > widest) {
      widest = gap
      west = lngs[i]
      east = lngs[i - 1] + 360
    }
  }
  return [
    [west, Math.min(...lats)],
    [east, Math.max(...lats)],
  ]
}
