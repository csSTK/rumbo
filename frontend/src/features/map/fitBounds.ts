import type { LngLat } from './geodesic'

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
