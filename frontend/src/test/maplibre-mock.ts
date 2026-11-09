import { vi } from 'vitest'

/** Stand-in for maplibre-gl in unit tests (jsdom has no WebGL). Markers are appended to the map container. */
export class MockMap {
  static instances: MockMap[] = []
  options: { container: HTMLElement; style: unknown }
  setStyle = vi.fn()
  fitBounds = vi.fn()
  remove = vi.fn()
  addControl = vi.fn()

  constructor(options: { container: HTMLElement; style: unknown }) {
    this.options = options
    MockMap.instances.push(this)
  }
}

export class MockMarker {
  element: HTMLElement
  lngLat: [number, number] | null = null

  constructor(options: { element: HTMLElement }) {
    this.element = options.element
  }

  setLngLat(lngLat: [number, number]) {
    this.lngLat = lngLat
    return this
  }

  addTo(map: MockMap) {
    map.options.container.appendChild(this.element)
    return this
  }

  remove() {
    this.element.remove()
    return this
  }
}

export const maplibreMock = {
  Map: MockMap,
  Marker: MockMarker,
  NavigationControl: class {},
  AttributionControl: class {},
}
