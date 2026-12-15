/** `code` is the ISO 3166-1 alpha-2 code the backend's `country_for_point` returns (Kosovo is XK). */
export type CountryFeature = {
  type: 'Feature'
  properties: { code: string; name: string }
  geometry:
    | { type: 'Polygon'; coordinates: number[][][] }
    | { type: 'MultiPolygon'; coordinates: number[][][][] }
}
export type CountryShapes = { type: 'FeatureCollection'; features: CountryFeature[] }

let shapes: Promise<CountryShapes> | undefined

/**
 * Natural Earth 1:110m countries. Loaded through a dynamic import so the GeoJSON is its own chunk
 * (not in the entry, not in the Workbox precache); memoised, a failed load can be retried.
 */
export function loadCountryShapes(): Promise<CountryShapes> {
  const loading = (shapes ??= import('./countries110m.json').then((m) => m.default as unknown as CountryShapes))
  loading.catch(() => {
    if (shapes === loading) shapes = undefined
  })
  return loading
}
