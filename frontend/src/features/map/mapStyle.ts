import type { ExpressionSpecification, LayerSpecification, StyleSpecification } from 'maplibre-gl'

export interface MapColors {
  land: string
  water: string
  road: string
  /** Place and road name text, and its halo. */
  label: string
  labelHalo: string
  /** Computed route lines. */
  route: string
  /** Straight-line estimate where no route is known. */
  routeEstimate: string
  /** Transport bookings (flight arcs, train/bus/ferry lines) and their number labels. */
  transport: string
}

const SOURCE = 'openfreemap'
/** TileJSON of the keyless OpenFreeMap vector tiles (also what offline download reads). */
export const TILEJSON_URL = 'https://tiles.openfreemap.org/planet'
/** OpenFreeMap glyph PBFs (same host as the tiles; fetched on demand, so labels are absent offline). */
export const GLYPHS_URL = 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf'
const FONT = ['Noto Sans Regular']
const FONT_BOLD = ['Noto Sans Bold']

/** Read the Glass Coast map colors from the active theme's CSS variables. */
export function readMapColors(): MapColors {
  const style = getComputedStyle(document.documentElement)
  const read = (name: string) => style.getPropertyValue(name).trim()
  return {
    land: read('--color-map-land'),
    water: read('--color-map-water'),
    road: read('--color-map-road'),
    label: read('--color-map-label'),
    labelHalo: read('--color-map-label-halo'),
    route: read('--color-accent'),
    routeEstimate: read('--color-ink-muted'),
    transport: read('--color-ink'),
  }
}

/**
 * Minimal Glass Coast base style over OpenFreeMap's keyless OpenMapTiles vector tiles:
 * land, water, roads and place/road name labels. Colors come in, none are hardcoded here.
 */
export function buildMapStyle(colors: MapColors): StyleSpecification {
  return {
    version: 8,
    glyphs: GLYPHS_URL,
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
      {
        id: 'road-label',
        type: 'symbol',
        source: SOURCE,
        'source-layer': 'transportation_name',
        minzoom: 11,
        filter: ['in', 'class', 'motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor'],
        layout: {
          'symbol-placement': 'line',
          'text-field': ['coalesce', ['get', 'name:latin'], ['get', 'name']],
          'text-font': FONT,
          'text-size': 11,
        },
        paint: labelPaint(colors),
      },
      {
        id: 'place-label',
        type: 'symbol',
        source: SOURCE,
        'source-layer': 'place',
        filter: ['in', 'class', 'country', 'state', 'city', 'town', 'village', 'suburb'],
        layout: {
          'text-field': ['coalesce', ['get', 'name:latin'], ['get', 'name']],
          'text-font': FONT_BOLD,
          'text-size': ['interpolate', ['linear'], ['zoom'], 3, 11, 10, 14, 15, 16],
          'text-max-width': 8,
        },
        paint: labelPaint(colors),
      },
    ],
  }
}

function labelPaint(colors: MapColors) {
  return { 'text-color': colors.label, 'text-halo-color': colors.labelHalo, 'text-halo-width': 1.5 }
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

export const TRANSPORT_SOURCE = 'transport'

/**
 * Transport above the route lines, in ink so it reads apart from the accent route: flights as a solid thin arc,
 * train/bus/ferry as a dashed straight line, and the number as a label at the midpoint.
 */
export function transportLayers(colors: MapColors): LayerSpecification[] {
  const layout = { 'line-cap': 'round', 'line-join': 'round' } as const
  const lines = ['==', ['geometry-type'], 'MultiLineString'] as ExpressionSpecification
  return [
    {
      id: 'transport-arc',
      type: 'line',
      source: TRANSPORT_SOURCE,
      filter: ['==', ['get', 'kind'], 'flight'],
      layout,
      paint: { 'line-color': colors.transport, 'line-width': 2, 'line-opacity': 0.75 },
    },
    {
      id: 'transport-line',
      type: 'line',
      source: TRANSPORT_SOURCE,
      filter: ['all', lines, ['!=', ['get', 'kind'], 'flight']],
      layout: { 'line-join': 'round' },
      paint: { 'line-color': colors.transport, 'line-width': 2, 'line-opacity': 0.75, 'line-dasharray': [3, 2] },
    },
    {
      id: 'transport-label',
      type: 'symbol',
      source: TRANSPORT_SOURCE,
      filter: ['==', ['geometry-type'], 'Point'],
      layout: { 'text-field': ['get', 'label'], 'text-font': FONT_BOLD, 'text-size': 12 },
      paint: { 'text-color': colors.transport, 'text-halo-color': colors.labelHalo, 'text-halo-width': 1.5 },
    },
  ]
}

export const PREVIEW_SOURCE = 'preview'
export const PREVIEW_LAYER_IDS = ['preview-route', 'preview-move', 'preview-move-arrow']

/** The assistant's proposal over the map: changed routes dashed in the accent, moves as a muted line with an arrow. */
export function previewLayers(colors: MapColors): LayerSpecification[] {
  const layout = { 'line-cap': 'round', 'line-join': 'round' } as const
  return [
    {
      id: 'preview-route',
      type: 'line',
      source: PREVIEW_SOURCE,
      filter: ['==', ['get', 'kind'], 'route'],
      layout,
      paint: { 'line-color': colors.route, 'line-width': 3, 'line-dasharray': [2, 2] },
    },
    {
      id: 'preview-move',
      type: 'line',
      source: PREVIEW_SOURCE,
      filter: ['==', ['get', 'kind'], 'move'],
      layout,
      paint: { 'line-color': colors.routeEstimate, 'line-width': 2 },
    },
    {
      id: 'preview-move-arrow',
      type: 'symbol',
      source: PREVIEW_SOURCE,
      filter: ['==', ['get', 'kind'], 'move'],
      layout: {
        'symbol-placement': 'line-center',
        'text-field': '\u203A',
        'text-font': FONT_BOLD,
        'text-size': 22,
        'text-rotation-alignment': 'map',
        'text-keep-upright': false,
        'text-allow-overlap': true,
      },
      paint: { 'text-color': colors.routeEstimate, 'text-halo-color': colors.labelHalo, 'text-halo-width': 1.5 },
    },
  ]
}
