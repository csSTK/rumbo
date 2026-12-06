import type { Map as MapLibreMap } from 'maplibre-gl'

/** What a story map shows: line segments ([lon, lat] pairs; dashed when estimated) and stop dots. */
export interface SnapshotInput {
  lines: { coordinates: [number, number][]; computed: boolean }[]
  points: [number, number][]
}

/** The offscreen canvas size in CSS pixels (3:2, wide enough for an A4 column). */
const WIDTH = 900
const HEIGHT = 540
const PADDING = 40
/** A map that never settles (no network, blocked tiles) gives up instead of hanging the page. */
const TIMEOUT_MS = 8000
const SINGLE_POINT_ZOOM = 11
const SOURCE = 'story-route'

let queue: Promise<unknown> = Promise.resolve()

/**
 * A static PNG data URL of the route, from an offscreen MapLibre canvas (preserveDrawingBuffer so
 * the pixels can be read), or null when there is nothing to draw, the device is offline, the map
 * fails or takes too long. The map is always disposed. Snapshots run one after another so a long
 * trip never holds more than one WebGL context. An aborted `signal` (the caller moved on to newer
 * input) skips the snapshot while it waits in the queue and stops it while it runs (null), so stale
 * maps never hold up the newer ones.
 */
export function snapshotRoute(input: SnapshotInput, signal?: AbortSignal): Promise<string | null> {
  const run = queue.then(() => (signal?.aborted ? null : render(input, signal).catch(() => null)))
  queue = run
  return run
}

function colors() {
  const style = getComputedStyle(document.documentElement)
  const read = (name: string) => style.getPropertyValue(name).trim()
  return { land: read('--color-map-land'), water: read('--color-map-water'), road: read('--color-map-road'), route: read('--color-accent'), muted: read('--color-ink-muted'), stop: read('--color-pop') }
}

async function render(input: SnapshotInput, signal?: AbortSignal): Promise<string | null> {
  const all = [...input.points, ...input.lines.flatMap((l) => l.coordinates)]
  if (all.length === 0 || navigator.onLine === false) return null
  // Same lazy chunk and worker setup as the interactive map.
  const [{ Map: MapLibre }, { buildMapStyle, readMapColors }] = await Promise.all([
    import('maplibre-gl'),
    import('../map/mapStyle'),
    import('../map/workerUrl'),
  ])
  if (signal?.aborted) return null
  const host = document.createElement('div')
  host.setAttribute('aria-hidden', 'true')
  host.style.cssText = `position:fixed;left:-99999px;top:0;width:${WIDTH}px;height:${HEIGHT}px;pointer-events:none`
  document.body.append(host)
  let map: MapLibreMap | null = null
  try {
    map = new MapLibre({
      container: host,
      style: buildMapStyle(readMapColors()),
      interactive: false,
      attributionControl: false,
      fadeDuration: 0,
      canvasContextAttributes: { preserveDrawingBuffer: true },
    })
    const ready = map
    const palette = colors()
    const settled = new Promise<boolean>((resolve) => {
      const timer = window.setTimeout(() => resolve(false), TIMEOUT_MS)
      signal?.addEventListener('abort', () => {
        window.clearTimeout(timer)
        resolve(false)
      })
      ready.on('style.load', () => {
        ready.addSource(SOURCE, {
          type: 'geojson',
          data: {
            type: 'FeatureCollection',
            features: [
              ...input.lines.map((l) => ({ type: 'Feature' as const, properties: { computed: l.computed }, geometry: { type: 'LineString' as const, coordinates: l.coordinates } })),
              ...input.points.map((p) => ({ type: 'Feature' as const, properties: {}, geometry: { type: 'Point' as const, coordinates: p } })),
            ],
          },
        })
        const lineLayout = { 'line-cap': 'round', 'line-join': 'round' } as const
        ready.addLayer({ id: 'story-line', type: 'line', source: SOURCE, filter: ['all', ['==', ['geometry-type'], 'LineString'], ['==', ['get', 'computed'], true]], layout: lineLayout, paint: { 'line-color': palette.route, 'line-width': 4 } })
        ready.addLayer({ id: 'story-line-estimate', type: 'line', source: SOURCE, filter: ['all', ['==', ['geometry-type'], 'LineString'], ['==', ['get', 'computed'], false]], layout: lineLayout, paint: { 'line-color': palette.muted, 'line-width': 3, 'line-dasharray': [2, 2] } })
        ready.addLayer({ id: 'story-stops', type: 'circle', source: SOURCE, filter: ['==', ['geometry-type'], 'Point'], paint: { 'circle-radius': 6, 'circle-color': palette.stop, 'circle-stroke-color': palette.land, 'circle-stroke-width': 2 } })
        if (all.length === 1) {
          ready.jumpTo({ center: all[0], zoom: SINGLE_POINT_ZOOM })
        } else {
          const lons = all.map((c) => c[0])
          const lats = all.map((c) => c[1])
          ready.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], { padding: PADDING, animate: false })
        }
        // The map is idle once the tiles in view are drawn.
        ready.once('idle', () => {
          window.clearTimeout(timer)
          resolve(true)
        })
      })
      ready.on('error', () => undefined)
    })
    if (!(await settled)) return null
    return ready.getCanvas().toDataURL('image/png')
  } finally {
    map?.remove()
    host.remove()
  }
}
