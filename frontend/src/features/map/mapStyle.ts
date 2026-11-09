import type { StyleSpecification } from 'maplibre-gl'

export interface MapColors {
  land: string
  water: string
  road: string
}

const SOURCE = 'openfreemap'

/** Read the Glass Coast map colors from the active theme's CSS variables. */
export function readMapColors(): MapColors {
  const style = getComputedStyle(document.documentElement)
  const read = (name: string) => style.getPropertyValue(name).trim()
  return {
    land: read('--color-map-land'),
    water: read('--color-map-water'),
    road: read('--color-map-road'),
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
      [SOURCE]: { type: 'vector', url: 'https://tiles.openfreemap.org/planet' },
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
