import { type GeoJSONSource, Map as MapLibreMap, Marker } from 'maplibre-gl'
import 'maplibre-gl/dist/maplibre-gl.css'
import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { useMapChannel, type MapPreview } from '../assistant/mapChannel'
import './workerUrl'
import { trackStyleReady } from './styleReady'
import { buildMapStyle, PREVIEW_LAYER_IDS, PREVIEW_SOURCE, previewLayers, readMapColors, ROUTE_SOURCE, routeLayers, TRANSPORT_SOURCE, transportLayers } from './mapStyle'
import { lngLatBounds, planarBbox } from './fitBounds'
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
  /** The stay whose section is in view in the itinerary: drawn with an accent ring. */
  active?: boolean
  /** The place the marker shows (itinerary, poll, POI and charger markers); mergeMarkers drops a POI dot whose place a stop marker already shows. */
  placeId?: string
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

/** Changed routes of a proposal preview as GeoJSON lines. */
function previewData(preview: MapPreview) {
  return {
    type: 'FeatureCollection' as const,
    features: preview.routes.map((geometry) => ({ type: 'Feature' as const, properties: { kind: 'route' }, geometry })),
  }
}

/** Zoom a fly-to lands on when the request names none. */
const FLY_ZOOM = 15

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

/** A design opacity token as the string MapLibre's marker option takes; undefined when unreadable (default opacity). */
function readOpacity(token: string): string | undefined {
  const value = getComputedStyle(document.documentElement).getPropertyValue(token).trim()
  return value || undefined
}

/** The markers the map fits to: stops (stay places only while there are none, so a selected day still zooms to its stops). */
function fitMarkers(markers: MapMarker[]): MapMarker[] {
  const placed = markers.filter((m) => !m.poi && !m.wish)
  const stops = placed.filter((m) => !m.stay && !m.lodging && !m.home)
  return stops.length > 0 ? stops : placed.filter((m) => !m.home)
}

/**
 * The points the map fits to: the stops (or the stay places while there are none), both ends of the shown
 * transport, the shown routes' boxes (the opened day's legs, or all in the overview), plus the trip origin (home pin).
 */
function fitPoints(markers: MapMarker[], transport: TransportLine[], routes: RouteLine[]): [number, number][] {
  const home = markers.filter((m) => m.home).map((m) => m.lngLat)
  return [...fitMarkers(markers).map((m) => m.lngLat), ...transportBounds(transport), ...routeCorners(routes), ...home]
}

/** The corners of each route's box, so a leg that bulges outside its stops is still in view without a long fit key. */
function routeCorners(routes: RouteLine[]): [number, number][] {
  return routes.flatMap((r) => {
    if (r.coordinates.length === 0) return []
    const lngs = r.coordinates.map((c) => c[0])
    const lats = r.coordinates.map((c) => c[1])
    return [
      [Math.min(...lngs), Math.min(...lats)],
      [Math.max(...lngs), Math.max(...lats)],
    ] as [number, number][]
  })
}

/** Full-bleed MapLibre map with one marker per stop; fits to the markers, clear of the sheet or panel. */
export default function TripMap({
  markers,
  routes = NO_ROUTES,
  transport = NO_TRANSPORT,
  inset = NO_INSET,
  fitBbox = null,
  focusBbox = null,
}: {
  markers: MapMarker[]
  routes?: RouteLine[]
  /** Transport bookings to draw (flight arcs, train/bus/ferry lines); the fit includes their endpoints. */
  transport?: TransportLine[]
  inset?: MapInset
  /** [min_lon, min_lat, max_lon, max_lat] the map fits to while there are no stops (a city trip's stay or destination). */
  fitBbox?: Bbox | null
  /** [min_lon, min_lat, max_lon, max_lat] the map fits to even while there are stops (an unfolded city of the plan); wins over fitBbox. */
  focusBbox?: Bbox | null
}) {
  const container = useRef<HTMLDivElement>(null)
  const refocusId = useRef<string | null>(null)
  const mapRef = useRef<MapLibreMap | null>(null)
  const routesRef = useRef(routes)
  routesRef.current = routes
  const transportRef = useRef(transport)
  transportRef.current = transport
  const drawRoutes = useRef<() => void>(() => {})
  const stopMarkers = useRef(new globalThis.Map<string, Marker>())
  const drawPreview = useRef<() => void>(() => {})
  const { t } = useTranslation('assistant')
  const channel = useMapChannel()
  const previewRef = useRef(channel.preview)
  previewRef.current = channel.preview
  const handledFly = useRef(channel.fly?.seq ?? 0)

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
    const styleState = trackStyleReady(map)

    drawRoutes.current = () => {
      if (!styleState.ready()) return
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
    drawPreview.current = () => {
      if (!styleState.ready()) return
      const preview = previewRef.current
      if (!preview) {
        PREVIEW_LAYER_IDS.forEach((id) => map.getLayer(id) && map.removeLayer(id))
        if (map.getSource(PREVIEW_SOURCE)) map.removeSource(PREVIEW_SOURCE)
        return
      }
      const data = previewData(preview)
      const source = map.getSource(PREVIEW_SOURCE) as GeoJSONSource | undefined
      if (source) {
        source.setData(data)
        return
      }
      map.addSource(PREVIEW_SOURCE, { type: 'geojson', data })
      previewLayers(readMapColors()).forEach((layer) => map.addLayer(layer))
    }
    // A new style (initial load, theme change) has no route source yet.
    map.on('style.load', () => {
      drawRoutes.current()
      drawPreview.current()
    })

    const restyle = () => styleState.restyle(buildMapStyle(readMapColors()))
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
    drawPreview.current()
  }, [channel.preview])

  useEffect(() => {
    const map = mapRef.current
    const fly = channel.fly
    if (!map || !fly || fly.seq === handledFly.current) return
    handledFly.current = fly.seq
    const target = { center: [fly.point.lon, fly.point.lat] as [number, number], zoom: fly.point.zoom ?? FLY_ZOOM }
    if (prefersReducedMotion()) map.jumpTo(target)
    else map.flyTo(target)
  }, [channel.fly])

  // Ghost markers of a preview and the places the assistant mentions; the map's own stops stay as they are.
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    const make = (name: string, attr: string, lngLat: [number, number]) => {
      const element = document.createElement('div')
      element.className = 'trip-map__marker'
      element.setAttribute('role', 'img')
      element.setAttribute('aria-label', name)
      element.setAttribute(attr, '')
      const opacity = attr === 'data-preview-added' ? readOpacity('--opacity-ghost') : undefined
      return new Marker({ element, opacity }).setLngLat(lngLat).addTo(map)
    }
    const placed = [
      ...(channel.preview?.added ?? []).map((a) =>
        make(t('preview.added', { name: a.name }), 'data-preview-added', [a.lon, a.lat]),
      ),
      ...(channel.places ?? []).map((p) => make(p.name, 'data-place', [p.lon, p.lat])),
    ]
    return () => placed.forEach((m) => m.remove())
  }, [channel.preview, channel.places, t])

  useEffect(() => {
    drawRoutes.current()
  }, [routes, transport])

  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    // The pin that had focus when the markers were rebuilt gets it back (the old element is gone) unless focus moved on meanwhile.
    const refocus = refocusId.current
    refocusId.current = null
    // A plain marker on top of a selectable one (a stop at its stay's place) must not swallow the tap.
    const selectableAt = new Set(markers.filter((m) => m.onSelect).map((m) => m.lngLat.join(',')))
    const placed = markers.map((m) => {
      const element = document.createElement('div')
      element.className = 'trip-map__marker'
      element.setAttribute('aria-label', m.name)
      element.setAttribute('data-marker-id', m.id)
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
        if (selectableAt.has(m.lngLat.join(','))) element.setAttribute('data-covers-selectable', '')
      }
      if (m.destination) element.setAttribute('data-destination', '')
      if (m.proposed) element.setAttribute('data-proposed', '')
      if (m.poi) element.setAttribute('data-poi', '')
      if (m.stay) element.setAttribute('data-stay', '')
      if (m.lodging) element.setAttribute('data-lodging', '')
      if (m.home) element.setAttribute('data-home', '')
      if (m.wish) element.setAttribute('data-wish', '')
      if (m.active) element.setAttribute('data-active', '')
      const marker = new Marker({ element }).setLngLat(m.lngLat).addTo(map)
      stopMarkers.current.set(m.id, marker)
      return marker
    })
    if (refocus && (document.activeElement === document.body || document.activeElement === null)) {
      const pin = Array.from(container.current?.querySelectorAll<HTMLElement>('[data-marker-id][data-selectable]') ?? []).find(
        (el) => el.getAttribute('data-marker-id') === refocus,
      )
      pin?.focus({ preventScroll: true })
    }
    return () => {
      const focused = document.activeElement
      refocusId.current =
        focused instanceof HTMLElement && focused.hasAttribute('data-selectable') && container.current?.contains(focused)
          ? focused.getAttribute('data-marker-id')
          : null
      placed.forEach((m) => m.remove())
      stopMarkers.current.clear()
    }
  }, [markers])

  // A stop a proposal would remove fades out until the preview is cleared.
  const removed = channel.preview?.removed
  useEffect(() => {
    if (!removed || removed.length === 0) return
    const hit = removed.flatMap((id) => {
      const marker = stopMarkers.current.get(id)
      return marker ? [marker] : []
    })
    const fade = readOpacity('--opacity-faded')
    const plain = hit.map((m) => m.getElement().getAttribute('aria-label') ?? '')
    hit.forEach((m, i) => {
      m.getElement().setAttribute('data-preview-removed', '')
      m.getElement().setAttribute('aria-label', t('preview.removed', { name: plain[i] }))
      // MapLibre owns the marker's inline opacity, so the fade goes through its own option.
      m.setOpacity(fade)
    })
    return () =>
      hit.forEach((m, i) => {
        m.getElement().removeAttribute('data-preview-removed')
        m.getElement().setAttribute('aria-label', plain[i])
        m.setOpacity()
      })
  }, [removed, markers, t])

  // The sheet and the tab bar cover the bottom of the map: the credit rides above them (see map.css).
  useEffect(() => {
    container.current?.style.setProperty('--map-attribution-bottom', `${inset.bottom}px`)
  }, [inset.bottom])

  // A stop a proposal would move is highlighted until the preview is cleared.
  const movedIds = channel.preview?.movedIds
  useEffect(() => {
    const el = container.current
    if (!el || !movedIds || movedIds.length === 0) return
    const hit = Array.from(el.querySelectorAll<HTMLElement>('[data-marker-id]')).filter((m) =>
      movedIds.includes(m.getAttribute('data-marker-id') ?? ''),
    )
    const plain = hit.map((m) => m.getAttribute('aria-label') ?? '')
    hit.forEach((m, i) => {
      m.setAttribute('data-preview-moved', '')
      m.setAttribute('aria-label', t('preview.moved', { name: plain[i] }))
    })
    return () =>
      hit.forEach((m, i) => {
        m.removeAttribute('data-preview-moved')
        m.setAttribute('aria-label', plain[i])
      })
  }, [movedIds, markers, t])

  // Fit only to itinerary stops (not POI search results), and only when the
  // set of stops changes, so adding search results never moves the view.
  const markersRef = useRef(markers)
  markersRef.current = markers
  const transportRefFit = useRef(transport)
  transportRefFit.current = transport
  const hasStops = markers.some((m) => !m.poi && !m.wish && !m.stay && !m.lodging && !m.home) || transport.length > 0
  // A box that crosses the antimeridian is ignored: the map fits the points instead.
  const focus = planarBbox(focusBbox)
  const fit = planarBbox(fitBbox)
  const bboxKey = focus ? focus.join(',') : fit && !hasStops ? fit.join(',') : ''
  const stopsKey =
    fitPoints(markers, transport, routes)
      .map(([lng, lat]) => `${lng},${lat}`)
      .join(';') + (bboxKey ? `|${bboxKey}` : '')

  const appliedPadding = useRef<{ top: number; right: number; bottom: number; left: number } | null>(null)
  function fitPadding() {
    return {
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
    }
  }

  function runFit(map: NonNullable<typeof mapRef.current>) {
    const stops = fitPoints(markersRef.current, transportRefFit.current, routesRef.current)
    const area = focus ?? (
      fit && !markersRef.current.some((m) => !m.poi && !m.wish && !m.stay && !m.lodging && !m.home) && transportRefFit.current.length === 0
        ? fit
        : null)
    if (stops.length === 0 && !area) return false
    const padding = fitPadding()
    appliedPadding.current = padding
    map.fitBounds(
      area
        ? [
            [area[0], area[1]],
            [area[2], area[3]],
          ]
        : lngLatBounds(stops),
      { padding, maxZoom: area ? CITY_ZOOM : SINGLE_POINT_ZOOM, animate: !prefersReducedMotion() },
    )
    return true
  }

  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    runFit(map)
    // Refit only when the stops change; a sheet snap moves the padding below without re-zooming.
  }, [stopsKey])

  // A sheet snap or panel resize slides the framed area (content inset) and keeps the zoom.
  // While a fit is still animating, easeTo would cancel it and leave the stops unframed: refit instead.
  useEffect(() => {
    const map = mapRef.current
    const last = appliedPadding.current
    if (!map || !last) return
    const padding = fitPadding()
    if (padding.bottom === last.bottom && padding.left === last.left) return
    if (map.isMoving?.() && runFit(map)) return
    appliedPadding.current = padding
    map.easeTo({ padding, duration: prefersReducedMotion() ? 0 : undefined })
  }, [inset.bottom, inset.left])

  return <div ref={container} className="trip-map" />
}
