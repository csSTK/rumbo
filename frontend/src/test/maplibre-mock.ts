import { vi } from 'vitest'

/** Stand-in for maplibre-gl in unit tests (jsdom has no WebGL). Markers are appended to the map container. */
export class MockMap {
  static instances: MockMap[] = []
  options: { container: HTMLElement; style: unknown }
  setStyle = vi.fn()
  fitBounds = vi.fn()
  easeTo = vi.fn()
  /** True while a camera animation runs; tests set it to simulate a fit in flight. */
  moving = false
  isMoving = vi.fn(() => this.moving)
  remove = vi.fn()
  flyTo = vi.fn()
  jumpTo = vi.fn()
  addControl = vi.fn()
  sources: Record<string, { data: any }> = {}
  layers: { id: string; paint: Record<string, unknown>; [key: string]: unknown }[] = []
  private handlers: Record<string, (() => void)[]> = {}

  // Like the real map while its tiles load: false throughout. Sources and layers belong after 'style.load'.
  isStyleLoaded = vi.fn(() => false)
  on = vi.fn((event: string, handler: () => void) => {
    ;(this.handlers[event] ??= []).push(handler)
    return this
  })
  addSource = vi.fn((id: string, spec: { data: unknown }) => {
    this.sources[id] = { data: spec.data }
  })
  getSource = vi.fn((id: string) =>
    this.sources[id] ? { setData: (data: unknown) => (this.sources[id].data = data) } : undefined,
  )
  addLayer = vi.fn((layer: { id: string; paint: Record<string, unknown> }) => {
    this.layers.push(layer)
  })
  removeLayer = vi.fn((id: string) => {
    this.layers = this.layers.filter((l) => l.id !== id)
  })
  removeSource = vi.fn((id: string) => {
    delete this.sources[id]
  })
  getLayer = vi.fn((id: string) => this.layers.find((l) => l.id === id))

  /** What MapLibre does on setStyle: sources and layers are gone until 'style.load'. */
  resetStyle() {
    this.sources = {}
    this.layers = []
  }
  emit(event: string) {
    this.handlers[event]?.forEach((h) => h())
  }

  constructor(options: { container: HTMLElement; style: unknown }) {
    this.options = options
    MockMap.instances.push(this)
  }
}

export class MockMarker {
  static instances: MockMarker[] = []
  element: HTMLElement
  lngLat: [number, number] | null = null
  /** What MapLibre would write as the inline opacity (undefined = default). */
  opacity: string | undefined

  constructor(options: { element: HTMLElement; opacity?: string }) {
    this.element = options.element
    this.opacity = options.opacity
    MockMarker.instances.push(this)
  }

  getElement() {
    return this.element
  }

  setOpacity(opacity?: string) {
    this.opacity = opacity
    return this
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
  setWorkerUrl: () => undefined,
}
