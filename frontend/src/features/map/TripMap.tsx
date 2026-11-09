import { Map as MapLibreMap, Marker } from 'maplibre-gl'
import 'maplibre-gl/dist/maplibre-gl.css'
import { useEffect, useRef } from 'react'
import { buildMapStyle, readMapColors } from './mapStyle'
import './map.css'

export interface MapMarker {
  id: string
  name: string
  lngLat: [number, number]
  /** The one coral marker: where the day ends. */
  destination: boolean
}

const FIT_PADDING = { top: 96, bottom: 96, left: 48, right: 48 }
const SINGLE_POINT_ZOOM = 11

function prefersReducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

/** Full-bleed MapLibre map with one marker per stop; fits to the markers. */
export default function TripMap({ markers }: { markers: MapMarker[] }) {
  const container = useRef<HTMLDivElement>(null)
  const mapRef = useRef<MapLibreMap | null>(null)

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
    const map = mapRef.current
    if (!map) return
    const placed = markers.map((m) => {
      const element = document.createElement('div')
      element.className = 'trip-map__marker'
      element.setAttribute('role', 'img')
      element.setAttribute('aria-label', m.name)
      if (m.destination) element.setAttribute('data-destination', '')
      return new Marker({ element }).setLngLat(m.lngLat).addTo(map)
    })
    if (markers.length > 0) {
      const lngs = markers.map((m) => m.lngLat[0])
      const lats = markers.map((m) => m.lngLat[1])
      map.fitBounds(
        [
          [Math.min(...lngs), Math.min(...lats)],
          [Math.max(...lngs), Math.max(...lats)],
        ],
        { padding: FIT_PADDING, maxZoom: SINGLE_POINT_ZOOM, animate: !prefersReducedMotion() },
      )
    }
    return () => placed.forEach((m) => m.remove())
  }, [markers])

  return <div ref={container} className="trip-map" />
}
