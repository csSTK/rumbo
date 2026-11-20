/** Great-circle arcs computed locally (no map library); longitude/latitude in degrees, [lon, lat] pairs. */
export type LngLat = [number, number]

const RAD = Math.PI / 180
const DEG = 180 / Math.PI

/** Angular distance (radians) between two points (haversine). */
function angle(a: LngLat, b: LngLat): number {
  const dLat = (b[1] - a[1]) * RAD
  const dLon = (b[0] - a[0]) * RAD
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin(dLon / 2) ** 2
  return 2 * Math.asin(Math.min(1, Math.sqrt(h)))
}

/** The point at fraction `f` (0..1) along the great circle from `a` to `b`; longitude in -180..180. */
export function greatCirclePoint(a: LngLat, b: LngLat, f: number): LngLat {
  const d = angle(a, b)
  // Coincident points have no direction; antipodal points no unique circle: fall back to a straight blend.
  if (d < 1e-9 || Math.abs(Math.PI - d) < 1e-6) return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]
  const k1 = Math.sin((1 - f) * d) / Math.sin(d)
  const k2 = Math.sin(f * d) / Math.sin(d)
  const x = k1 * Math.cos(a[1] * RAD) * Math.cos(a[0] * RAD) + k2 * Math.cos(b[1] * RAD) * Math.cos(b[0] * RAD)
  const y = k1 * Math.cos(a[1] * RAD) * Math.sin(a[0] * RAD) + k2 * Math.cos(b[1] * RAD) * Math.sin(b[0] * RAD)
  const z = k1 * Math.sin(a[1] * RAD) + k2 * Math.sin(b[1] * RAD)
  return [Math.atan2(y, x) * DEG, Math.atan2(z, Math.hypot(x, y)) * DEG]
}

/**
 * The great-circle arc from `a` to `b` as line segments, split wherever it crosses the antimeridian
 * (each part ends/starts exactly at +-180, so the map never draws a line across the whole world).
 */
export function geodesicSegments(a: LngLat, b: LngLat): LngLat[][] {
  const d = angle(a, b)
  if (d < 1e-9) return [[a, b]]
  const steps = Math.max(8, Math.ceil((d / Math.PI) * 96))
  const points: LngLat[] = [a]
  for (let i = 1; i < steps; i++) points.push(greatCirclePoint(a, b, i / steps))
  points.push(b)
  const segments: LngLat[][] = [[points[0]]]
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1]
    const cur = points[i]
    if (Math.abs(cur[0] - prev[0]) > 180) {
      const side = prev[0] > 0 ? 180 : -180
      const toEdge = side - prev[0]
      const total = cur[0] + (side > 0 ? 360 : -360) - prev[0] // longitude step with the wrap undone
      const lat = prev[1] + (cur[1] - prev[1]) * (toEdge / total)
      segments.at(-1)!.push([side, lat])
      segments.push([[-side, lat]])
    }
    segments.at(-1)!.push(cur)
  }
  return segments
}
