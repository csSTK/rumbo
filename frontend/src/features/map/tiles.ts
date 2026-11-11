/** Slippy-map tile math and the offline corridor around a trip's routes and stops. */

export interface Tile {
  z: number
  x: number
  y: number
}

export type LngLat = [number, number]

/** Offline zoom range (HANDOFF: tiles cached in a corridor around routes and stops, zoom 6-15). */
export const MIN_ZOOM = 6
export const MAX_ZOOM = 15
/** OpenFreeMap serves tiles up to zoom 14; the map overzooms them for zoom 15. */
export const SOURCE_MAX_ZOOM = 14
/** Largest corridor offered for download. */
export const MAX_TILES = 8000
/** Average vector tile size, for the estimate before anything is downloaded. */
export const ESTIMATED_TILE_BYTES = 30 * 1024

const EARTH_KM = 40075.017
const KM_PER_DEG_LAT = 111.32
const MAX_LAT = 85.0511

/** Half-width of the corridor around a route, in km, per zoom (wide when zoomed out, narrow close up). */
const ROUTE_BUFFER_KM: Record<number, number> = {
  6: 12, 7: 12, 8: 10, 9: 8, 10: 6, 11: 5, 12: 3, 13: 2, 14: 1, 15: 0.5,
}
/** Radius around a stop, in km, per zoom. */
const STOP_RADIUS_KM: Record<number, number> = {
  6: 25, 7: 25, 8: 20, 9: 15, 10: 10, 11: 8, 12: 6, 13: 4, 14: 3, 15: 2,
}

export function lngLatToTile(lng: number, lat: number, z: number): Tile {
  const n = 2 ** z
  const clampedLat = Math.max(-MAX_LAT, Math.min(MAX_LAT, lat))
  const rad = (clampedLat * Math.PI) / 180
  const x = Math.floor(((lng + 180) / 360) * n)
  const y = Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n)
  const clamp = (v: number) => Math.max(0, Math.min(n - 1, v))
  return { z, x: clamp(x), y: clamp(y) }
}

function tileKm(lat: number, z: number): number {
  return (EARTH_KM * Math.cos((lat * Math.PI) / 180)) / 2 ** z
}

function distanceKm(a: LngLat, b: LngLat): number {
  const dy = (b[1] - a[1]) * KM_PER_DEG_LAT
  const dx = (b[0] - a[0]) * KM_PER_DEG_LAT * Math.cos((((a[1] + b[1]) / 2) * Math.PI) / 180)
  return Math.hypot(dx, dy)
}

/** Adds every tile at zoom `z` that touches the square of half-width `km` around the point. */
function addAround(out: Set<string>, [lng, lat]: LngLat, km: number, z: number) {
  const dLat = km / KM_PER_DEG_LAT
  const dLng = km / (KM_PER_DEG_LAT * Math.max(Math.cos((lat * Math.PI) / 180), 0.01))
  const a = lngLatToTile(lng - dLng, lat + dLat, z)
  const b = lngLatToTile(lng + dLng, lat - dLat, z)
  for (let x = a.x; x <= b.x; x++) for (let y = a.y; y <= b.y; y++) out.add(`${z}/${x}/${y}`)
}

function fromKey(key: string): Tile {
  const [z, x, y] = key.split('/').map(Number)
  return { z, x, y }
}

/** Collapses tiles above `maxZoom` into their parent at `maxZoom` and removes duplicates. */
export function sourceTiles(tiles: Tile[], maxZoom: number = SOURCE_MAX_ZOOM): Tile[] {
  const seen = new Set<string>()
  const out: Tile[] = []
  for (const t of tiles) {
    const shift = Math.max(0, t.z - maxZoom)
    const c = { z: t.z - shift, x: t.x >> shift, y: t.y >> shift }
    const k = `${c.z}/${c.x}/${c.y}`
    if (!seen.has(k)) {
      seen.add(k)
      out.push(c)
    }
  }
  return out
}

export interface CorridorPlan {
  /** Unique tiles to store, zoom 6 to the source maximum. */
  tiles: Tile[]
  count: number
  estimatedBytes: number
  /** More tiles than `MAX_TILES`: not offered for download. */
  overCap: boolean
}

/**
 * Tiles within a buffer around each route line and a radius around each stop, zoom 6-15.
 * Planning stops as soon as the unique tile count exceeds `MAX_TILES`: the plan is then over-cap,
 * `count` is the number reached so far (a lower bound) and `tiles` is empty.
 */
export function planCorridor(lines: LngLat[][], stops: LngLat[]): CorridorPlan {
  const keys = new Set<string>()
  const over = () => keys.size > MAX_TILES
  // Zoom 15 is drawn from the zoom 14 tiles, so planning stops at the source maximum.
  for (let z = MIN_ZOOM; z <= Math.min(MAX_ZOOM, SOURCE_MAX_ZOOM); z++) {
    const buffer = ROUTE_BUFFER_KM[z]
    for (const line of lines) {
      if (line.length === 1) addAround(keys, line[0], buffer, z)
      for (let i = 1; i < line.length; i++) {
        const [a, b] = [line[i - 1], line[i]]
        // Sample at half a tile so no tile along the way is skipped.
        const step = Math.max(tileKm((a[1] + b[1]) / 2, z) / 2, 0.05)
        const parts = Math.max(1, Math.ceil(distanceKm(a, b) / step))
        for (let k = 0; k <= parts; k++) {
          const f = k / parts
          addAround(keys, [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f], buffer, z)
          if (over()) return overCapPlan(keys.size)
        }
      }
    }
    for (const stop of stops) {
      addAround(keys, stop, STOP_RADIUS_KM[z], z)
      if (over()) return overCapPlan(keys.size)
    }
  }
  const tiles = sourceTiles([...keys].map(fromKey))
  return {
    tiles,
    count: tiles.length,
    estimatedBytes: tiles.length * ESTIMATED_TILE_BYTES,
    overCap: tiles.length > MAX_TILES,
  }
}

function overCapPlan(count: number): CorridorPlan {
  return { tiles: [], count, estimatedBytes: count * ESTIMATED_TILE_BYTES, overCap: true }
}

export function tileUrl(template: string, t: Tile): string {
  return template.replace('{z}', String(t.z)).replace('{x}', String(t.x)).replace('{y}', String(t.y))
}
