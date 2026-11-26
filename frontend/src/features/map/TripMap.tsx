import { type GeoJSONSource, Map as MapLibreMap, Marker } from 'maplibre-gl'
import 'maplibre-gl/dist/maplibre-gl.css'
import { useEffect, useRef } from 'react'
import './workerUrl'
import { buildMapStyle, readMapColors, ROUTE_SOURCE, routeLayers, TRANSPORT_SOURCE, transportLayers } from './mapStyle'
import { lngLatBounds } from './fitBounds'
import { transportBounds, type TransportLine } from './transportLines'
import type { Bbox } from '../trips/api'
import './map.css'

export interface MapMarker {
  id: string
  name: string
  lngLat: [number, number]
  /** The one coral marker: where the day ends. */
  destination: boolean
  /** An AI-drafted stop that is not in the itinerary yet (drawn hollow). */
  proposed?: boolean
  /** A search result (campsite, fuel, charger), drawn as a smaller marker. */
  poi?: boolean
  /** The place of a stay (nights at one place), drawn as a larger ink marker under the stops. */
  stay?: boolean
  /** Where the traveller sleeps (a hotel, hostel or campsite), drawn as a sleep marker; does not drive the fit. */
  lodging?: boolean
  /** A saved place from the trip wishlist, drawn as a ringed pin; it never drives the fit. */
  wish?: boolean
  /** The trip origin ("Start and end", home), drawn as a home pin; it always joins the overview fit. */
  home?: boolean
  /** Makes the marker a button (tap, Enter or Space); not used for plain itinerary stops. */
  onSelect?: () => void
}

export interface RouteLine {
  id: string
  /** [lon, lat] pairs. */
  coordinates: [number, number][]
  /** False for a straight-line estimate (dashed). */
  computed: boolean
}

function routeData(routes: RouteLine[]) {
  return {
    type: 'FeatureCollection' as const,
    features: routes.map((r) => ({
      type: 'Feature' as const,
      properties: { id: r.id, computed: r.computed },
      geometry: { type: 'LineString' as const, coordinates: r.coordinates },
    })),
  }
}

/** Lines for each booking (flight arcs may be split at the antimeridian) plus one number label at its midpoint. */
function transportData(lines: TransportLine[]) {
  return {
    type: 'FeatureCollection' as const,
    features: lines.flatMap((l) => [
      {
        type: 'Feature' as const,
        properties: { id: l.id, kind: l.kind },
        geometry: { type: 'MultiLineString' as const, coordinates: l.segments },
      },
      ...(l.number
        ? [{ type: 'Feature' as const, properties: { id: l.id, kind: l.kind, label: l.number }, geometry: { type: 'Point' as const, coordinates: l.mid } }]
        : []),
    ]),
  }
}

const NO_ROUTES: RouteLine[] = []
const NO_TRANSPORT: TransportLine[] = []
const FIT_PADDING = { top: 96, bottom: 96, left: 48, right: 48 }
/** Breathing room between a marker and the edge of the glass sheet / side panel. */
const SHEET_GAP = 24
/** The band of map that must stay visible, so MapLibre can still fit the stops. */
const MIN_VISIBLE = 160

/** Padding for a covered edge, capped so at least MIN_VISIBLE px remain (size 0 = unmeasured: no cap). */
function clampPadding(wanted: number, floor: number, opposite: number, size: number): number {
  const capped = size > 0 ? Math.min(wanted, size - opposite - MIN_VISIBLE) : wanted
  return Math.max(floor, capped)
}
const SINGLE_POINT_ZOOM = 11
/** A city's bbox may zoom in further than a lone point. */
const CITY_ZOOM = 14

function prefersReducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

/** Pixels of the map covered by the glass sheet (bottom on phones) or side panel (left on desktop). */
export interface MapInset {
  bottom: number
  left: number
}

const NO_INSET: MapInset = { bottom: 0, left: 0 }

/** The markers the map fits to: stops (stay places only while there are none, so a selected day still zooms to its stops). */
function fitMarkers(markers: MapMarker[]): MapMarker[] {
  const placed = markers.filter((m) => !m.poi && !m.wish)
  const stops = placed.filter((m) => !m.stay && !m.lodging && !m.home)
  return stops.length > 0 ? stops : placed.filter((m) => !m.home)
}

/**
 * The points the map fits to: the stops (or the stay places while there are none) and both ends of the shown
 * transport, plus the trip origin (home pin).
 */
function fitPoints(markers: MapMarker[], transport: TransportLine[]): [number, number][] {
  const home = markers.filter((m) => m.home).map((m) => m.lngLat)
  return [...fitMarkers(markers).map((m) => m.lngLat), ...transportBounds(transport), ...home]
}

/** Full-bleed MapLibre map with one marker per stop; fits to the markers, clear of the sheet or panel. */
export default function TripMap({
  markers,
  routes = NO_ROUTES,
  transport = NO_TRANSPORT,
  inset = NO_INSET,
  fitBbox = null,
}: {
  markers: MapMarker[]
  routes?: RouteLine[]
  /** Transport bookings to draw (flight arcs, train/bus/ferry lines); the fit includes their endpoints. */
  transport?: TransportLine[]
  inset?: MapInset
  /** [min_lon, min_lat, max_lon, max_lat] the map fits to while there are no stops (a city trip's stay or destination). */
  fitBbox?: Bbox | null
}) {
  const container = useRef<HTMLDivElement>(null)
  const mapRef = useRef<MapLibreMap | null>(null)
  const routesRef = useRef(routes)
  routesRef.current = routes
  const transportRef = useRef(transport)
  transportRef.current = transport
  const drawRoutes = useRef<() => void>(() => {})

  useEffect(() => {
    const el = container.current
    if (!el) return
    const map = new MapLibreMap({
      container: el,
      style: buildMapStyle(readMapColors()),
      center: [0, 20],
      zoom: 1,
      attributionControl: { compact: true },
    })
    mapRef.current = map

    drawRoutes.current = () => {
      if (!map.isStyleLoaded()) return
      const data = routeData(routesRef.current)
      const lines = transportData(transportRef.current)
      const source = map.getSource(ROUTE_SOURCE) as GeoJSONSource | undefined
      if (source) {
        source.setData(data)
        ;(map.getSource(TRANSPORT_SOURCE) as GeoJSONSource | undefined)?.setData(lines)
        return
      }
      const colors = readMapColors()
      map.addSource(ROUTE_SOURCE, { type: 'geojson', data })
      routeLayers(colors).forEach((layer) => map.addLayer(layer))
      map.addSource(TRANSPORT_SOURCE, { type: 'geojson', data: lines })
      transportLayers(colors).forEach((layer) => map.addLayer(layer))
    }
    // A new style (initial load, theme change) has no route source yet.
    map.on('style.load', () => drawRoutes.current())

    const restyle = () => map.setStyle(buildMapStyle(readMapColors()))
    const observer = new MutationObserver(restyle)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    })
    const scheme = window.matchMedia?.('(prefers-color-scheme: dark)')
    scheme?.addEventListener?.('change', restyle)
    return () => {
      observer.disconnect()
      scheme?.removeEventListener?.('change', restyle)
      map.remove()
      mapRef.current = null
    }
  }, [])

  useEffect(() => {
    drawRoutes.current()
  }, [routes, transport])

  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    const placed = markers.map((m) => {
      const element = document.createElement('div')
      element.className = 'trip-map__marker'
      element.setAttribute('aria-label', m.name)
      const select = m.onSelect
      if (select) {
        element.setAttribute('role', 'button')
        element.setAttribute('tabindex', '0')
        element.setAttribute('data-selectable', '')
        element.addEventListener('click', (e) => {
          e.stopPropagation()
          select()
        })
        element.addEventListener('keydown', (e) => {
          if (e.key !== 'Enter' && e.key !== ' ') return
          e.preventDefault()
          select()
        })
      } else {
        element.setAttribute('role', 'img')
      }
      if (m.destination) element.setAttribute('data-destination', '')
      if (m.proposed) element.setAttribute('data-proposed', '')
      if (m.poi) element.setAttribute('data-poi', '')
      if (m.stay) element.setAttribute('data-stay', '')
      if (m.lodging) element.setAttribute('data-lodging', '')
      if (m.home) element.setAttribute('data-home', '')
      if (m.wish) element.setAttribute('data-wish', '')
      return new Marker({ element }).setLngLat(m.lngLat).addTo(map)
    })
    return () => placed.forEach((m) => m.remove())
  }, [markers])

  // Fit only to itinerary stops (not POI search results), and only when the
  // set of stops changes, so adding search results never moves the view.
  const markersRef = useRef(markers)
  markersRef.current = markers
  const transportRefFit = useRef(transport)
  transportRefFit.current = transport
  const hasStops = markers.some((m) => !m.poi && !m.wish && !m.stay && !m.lodging && !m.home) || transport.length > 0
  const bboxKey = fitBbox && !hasStops ? fitBbox.join(',') : ''
  const stopsKey =
    fitPoints(markers, transport)
      .map(([lng, lat]) => `${lng},${lat}`)
      .join(';') + (bboxKey ? `|${bboxKey}` : '')

  useEffect(() => {
    const map = mapRef.current
    const stops = fitPoints(markersRef.current, transportRefFit.current)
    const area =
      fitBbox && !markersRef.current.some((m) => !m.poi && !m.wish && !m.stay && !m.lodging && !m.home) && transportRefFit.current.length === 0
        ? fitBbox
        : null
    if (!map || (stops.length === 0 && !area)) return
    map.fitBounds(
      area
        ? [
            [area[0], area[1]],
            [area[2], area[3]],
          ]
        : lngLatBounds(stops),
      {
        padding: {
          ...FIT_PADDING,
          bottom: clampPadding(
            inset.bottom > 0 ? inset.bottom + SHEET_GAP : 0,
            FIT_PADDING.bottom,
            FIT_PADDING.top,
            container.current?.clientHeight ?? 0,
          ),
          left: clampPadding(
            FIT_PADDING.left + inset.left,
            FIT_PADDING.left,
            FIT_PADDING.right,
            container.current?.clientWidth ?? 0,
          ),
        },
        maxZoom: area ? CITY_ZOOM : SINGLE_POINT_ZOOM, animate: !prefersReducedMotion(),
      },
    )
    // Refit when the stops change or the sheet moves to another snap point.
  }, [stopsKey, inset.bottom, inset.left])

  return <div ref={container} className="trip-map" />
}
