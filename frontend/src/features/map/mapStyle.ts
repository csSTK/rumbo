import type { ExpressionSpecification, LayerSpecification, StyleSpecification } from 'maplibre-gl'

export interface MapColors {
  land: string
  water: string
  road: string
  /** Computed route lines. */
  route: string
  /** Straight-line estimate where no route is known. */
  routeEstimate: string
}

const SOURCE = 'openfreemap'
/** TileJSON of the keyless OpenFreeMap vector tiles (also what offline download reads). */
export const TILEJSON_URL = 'https://tiles.openfreemap.org/planet'

/** Read the Glass Coast map colors from the active theme's CSS variables. */
export function readMapColors(): MapColors {
  const style = getComputedStyle(document.documentElement)
  const read = (name: string) => style.getPropertyValue(name).trim()
  return {
    land: read('--color-map-land'),
    water: read('--color-map-water'),
    road: read('--color-map-road'),
    route: read('--color-accent'),
    routeEstimate: read('--color-ink-muted'),
  }
}

/**
 * Minimal Glass Coast base style over OpenFreeMap's keyless OpenMapTiles vector tiles:
 * land, water and roads only (no labels yet). Colors come in, none are hardcoded here.
 */
export function buildMapStyle(colors: MapColors): StyleSpecification {
  return {
    version: 8,
    sources: {
      [SOURCE]: { type: 'vector', url: TILEJSON_URL },
    },
    layers: [
      { id: 'land', type: 'background', paint: { 'background-color': colors.land } },
      {
        id: 'water',
        type: 'fill',
        source: SOURCE,
        'source-layer': 'water',
        paint: { 'fill-color': colors.water },
      },
      {
        id: 'road',
        type: 'line',
        source: SOURCE,
        'source-layer': 'transportation',
        filter: ['in', 'class', 'motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor'],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': colors.road,
          'line-width': ['interpolate', ['linear'], ['zoom'], 5, 0.5, 10, 1.5, 15, 5],
        },
      },
    ],
  }
}

export const ROUTE_SOURCE = 'route'

/** Route lines drawn above the base style: solid for computed legs, dashed for estimates. */
export function routeLayers(colors: MapColors): LayerSpecification[] {
  const layout = { 'line-cap': 'round', 'line-join': 'round' } as const
  const width = ['interpolate', ['linear'], ['zoom'], 4, 2, 10, 4, 15, 7] as ExpressionSpecification
  return [
    {
      id: 'route-line',
      type: 'line',
      source: ROUTE_SOURCE,
      filter: ['==', ['get', 'computed'], true],
      layout,
      paint: { 'line-color': colors.route, 'line-width': width },
    },
    {
      id: 'route-line-estimate',
      type: 'line',
      source: ROUTE_SOURCE,
      filter: ['==', ['get', 'computed'], false],
      layout: { 'line-join': 'round' },
      paint: { 'line-color': colors.routeEstimate, 'line-width': 2.5, 'line-dasharray': [2, 2] },
    },
  ]
}
