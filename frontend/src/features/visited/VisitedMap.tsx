import type { FilterSpecification, GeoJSONSource, LayerSpecification, Map as MapLibreMap } from 'maplibre-gl'
import { useEffect, useRef } from 'react'
import { lngLatBounds } from '../map/fitBounds'
import { trackStyleReady } from '../map/styleReady'
import { buildMapStyle, readMapColors, type MapColors } from '../map/mapStyle'
import { loadCountryShapes, type CountryShapes } from './countryShapes'
import './visited-map.css'

/** A visited place as the map needs it; extra fields travel along to `onPlaceSelect`. */
export interface VisitedMapPlace {
  id: string
  name: string
  lat: number
  lon: number
}

export const COUNTRY_SOURCE = 'visited-countries'
export const COUNTRY_LAYER = 'visited-country-fill'
export const PLACE_SOURCE = 'visited-places'
export const CLUSTER_LAYER = 'visited-place-cluster'
export const CLUSTER_COUNT_LAYER = 'visited-place-cluster-count'
export const PLACE_LAYER = 'visited-place-point'

const FONT_BOLD = ['Noto Sans Bold']
const FIT_PADDING = 48
const SINGLE_POINT_ZOOM = 6
const CLUSTER_RADIUS = 50
const CLUSTER_MAX_ZOOM = 12
const NO_PLACES: VisitedMapPlace[] = []

function prefersReducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

function countryFilter(codes: string[]): FilterSpecification {
  return ['in', ['get', 'code'], ['literal', Array.from(new Set(codes))]]
}

function placeData(places: VisitedMapPlace[]) {
  return {
    type: 'FeatureCollection' as const,
    features: places.map((p) => ({
      type: 'Feature' as const,
      properties: { id: p.id, name: p.name },
      geometry: { type: 'Point' as const, coordinates: [p.lon, p.lat] },
    })),
  }
}

function inverseInk(): string {
  return getComputedStyle(document.documentElement).getPropertyValue('--color-ink-inverse').trim()
}

function countryLayer(colors: MapColors, codes: string[]): LayerSpecification {
  return {
    id: COUNTRY_LAYER,
    type: 'fill',
    source: COUNTRY_SOURCE,
    filter: countryFilter(codes),
    paint: { 'fill-color': colors.route, 'fill-opacity': 0.28 },
  }
}

function placeLayers(colors: MapColors): LayerSpecification[] {
  return [
    {
      id: CLUSTER_LAYER,
      type: 'circle',
      source: PLACE_SOURCE,
      filter: ['has', 'point_count'],
      paint: {
        'circle-color': colors.route,
        'circle-radius': ['step', ['get', 'point_count'], 16, 10, 20, 50, 26],
        'circle-stroke-width': 2,
        'circle-stroke-color': colors.labelHalo,
      },
    },
    {
      id: CLUSTER_COUNT_LAYER,
      type: 'symbol',
      source: PLACE_SOURCE,
      filter: ['has', 'point_count'],
      layout: { 'text-field': ['get', 'point_count_abbreviated'], 'text-font': FONT_BOLD, 'text-size': 13 },
      paint: { 'text-color': inverseInk() },
    },
    {
      id: PLACE_LAYER,
      type: 'circle',
      source: PLACE_SOURCE,
      filter: ['!', ['has', 'point_count']],
      paint: {
        'circle-color': colors.route,
        'circle-radius': 7,
        'circle-stroke-width': 2,
        'circle-stroke-color': colors.labelHalo,
      },
    },
  ]
}

/**
 * World map of where I've been: the visited countries filled in the accent color (shapes from the lazy
 * `loadCountryShapes()` chunk, requested on mount) and the visited places as clustered points. A cluster
 * click zooms in, a place click calls `onPlaceSelect`. Without the shapes (offline and never cached) the
 * map still shows the places.
 */
export default function VisitedMap<P extends VisitedMapPlace = VisitedMapPlace>({
  countryCodes,
  places = NO_PLACES as P[],
  onPlaceSelect,
}: {
  /** ISO 3166-1 alpha-2 codes to fill. */
  countryCodes: string[]
  places?: P[]
  onPlaceSelect?: (place: P) => void
}) {
  const container = useRef<HTMLDivElement>(null)
  const mapRef = useRef<MapLibreMap | null>(null)
  const shapes = useRef<CountryShapes | null>(null)
  const codesRef = useRef(countryCodes)
  codesRef.current = countryCodes
  const placesRef = useRef(places)
  placesRef.current = places
  const selectRef = useRef(onPlaceSelect)
  selectRef.current = onPlaceSelect
  const draw = useRef<() => void>(() => {})
  const fit = useRef<() => void>(() => {})

  useEffect(() => {
    const el = container.current
    if (!el) return
    let alive = true
    let teardown = () => {}
    // maplibre-gl stays out of this module's static imports: it only belongs to the map chunk.
    void Promise.all([import('maplibre-gl'), import('maplibre-gl/dist/maplibre-gl.css'), import('../map/workerUrl')]).then(
      ([maplibre]) => {
        if (alive) teardown = mount(el, maplibre.Map)
      },
    )
    return () => {
      alive = false
      teardown()
    }

    function mount(el: HTMLDivElement, MapLibre: typeof MapLibreMap) {
    const map = new MapLibre({
      container: el,
      style: buildMapStyle(readMapColors()),
      center: [0, 20],
      zoom: 1,
      attributionControl: { compact: true },
    })
    mapRef.current = map
    let mounted = true
    const styleState = trackStyleReady(map)

    draw.current = () => {
      if (!styleState.ready()) return
      const colors = readMapColors()
      const loaded = shapes.current
      if (loaded) {
        const source = map.getSource(COUNTRY_SOURCE) as GeoJSONSource | undefined
        if (source) {
          map.setFilter(COUNTRY_LAYER, countryFilter(codesRef.current))
        } else {
          map.addSource(COUNTRY_SOURCE, { type: 'geojson', data: loaded as never })
          // Below the place layers, whichever of shapes and places got here first.
          map.addLayer(countryLayer(colors, codesRef.current), map.getLayer(CLUSTER_LAYER) ? CLUSTER_LAYER : undefined)
        }
      }
      const data = placeData(placesRef.current)
      const source = map.getSource(PLACE_SOURCE) as GeoJSONSource | undefined
      if (source) {
        source.setData(data)
      } else {
        map.addSource(PLACE_SOURCE, {
          type: 'geojson',
          data,
          cluster: true,
          clusterRadius: CLUSTER_RADIUS,
          clusterMaxZoom: CLUSTER_MAX_ZOOM,
        })
        placeLayers(colors).forEach((layer) => map.addLayer(layer))
      }
    }
    // A new style (initial load, theme change) has none of our sources yet.
    map.on('style.load', () => draw.current())

    map.on('click', CLUSTER_LAYER, async (e) => {
      const feature = e.features?.[0]
      if (!feature || feature.geometry.type !== 'Point') return
      const source = map.getSource(PLACE_SOURCE) as GeoJSONSource | undefined
      const clusterId = feature.properties?.cluster_id
      if (!source || clusterId === undefined) return
      try {
        const zoom = await source.getClusterExpansionZoom(clusterId)
        if (!mounted) return
        const target = { center: feature.geometry.coordinates as [number, number], zoom }
        if (prefersReducedMotion()) map.jumpTo(target)
        else map.easeTo(target)
      } catch {
        // The source went away (theme change); nothing to zoom into.
      }
    })
    map.on('click', PLACE_LAYER, (e) => {
      const id = e.features?.[0]?.properties?.id
      const place = placesRef.current.find((p) => p.id === id)
      if (place) selectRef.current?.(place)
    })
    map.on('mouseenter', CLUSTER_LAYER, () => (map.getCanvas().style.cursor = 'pointer'))
    map.on('mouseleave', CLUSTER_LAYER, () => (map.getCanvas().style.cursor = ''))
    map.on('mouseenter', PLACE_LAYER, () => (map.getCanvas().style.cursor = 'pointer'))
    map.on('mouseleave', PLACE_LAYER, () => (map.getCanvas().style.cursor = ''))

    // Only requested here; if it cannot be loaded (offline, chunk not cached) the places still show.
    loadCountryShapes().then(
      (loaded) => {
        if (!mounted) return
        shapes.current = loaded
        draw.current()
      },
      () => undefined,
    )

    const restyle = () => styleState.restyle(buildMapStyle(readMapColors()))
    const observer = new MutationObserver(restyle)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    const scheme = window.matchMedia?.('(prefers-color-scheme: dark)')
    scheme?.addEventListener?.('change', restyle)
    draw.current()
    fit.current()
    return () => {
      mounted = false
      observer.disconnect()
      scheme?.removeEventListener?.('change', restyle)
      map.remove()
      mapRef.current = null
    }
    }
  }, [])

  const codesKey = countryCodes.join(',')
  useEffect(() => {
    draw.current()
  }, [codesKey, places])

  // Frame the places when the set changes (year filter), not on every redraw.
  fit.current = () => {
    const map = mapRef.current
    const points = placesRef.current.map((p) => [p.lon, p.lat] as [number, number])
    if (!map || points.length === 0) return
    map.fitBounds(lngLatBounds(points), {
      padding: FIT_PADDING,
      maxZoom: SINGLE_POINT_ZOOM,
      animate: !prefersReducedMotion(),
    })
  }
  const fitKey = places.map((p) => `${p.lon},${p.lat}`).join(';')
  useEffect(() => {
    fit.current()
  }, [fitKey])

  return <div ref={container} className="visited-map" />
}
