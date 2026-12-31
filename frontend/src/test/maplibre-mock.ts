import { vi } from 'vitest'

type LayerHandler = (e: any) => void

/**
 * Stand-in for maplibre-gl in unit tests (jsdom has no WebGL). Markers are appended to the map container.
 * Records sources, layers, filters and layer-scoped handlers so tests can check what a component added.
 */
export class MockMap {
  static instances: MockMap[] = []
  options: { container: HTMLElement; style: unknown }
  setStyle = vi.fn()
  fitBounds = vi.fn()
  remove = vi.fn()
  flyTo = vi.fn()
  jumpTo = vi.fn()
  easeTo = vi.fn()
  addControl = vi.fn()
  sources: Record<string, { data: any }> = {}
  /** The spec each source was added with (e.g. `cluster: true`). */
  sourceSpecs: Record<string, any> = {}
  layers: { id: string; paint: Record<string, unknown>; [key: string]: unknown }[] = []
  /** The last filter set per layer id through setFilter. */
  filters: Record<string, unknown> = {}
  /** Layer-scoped handlers, keyed `${event}:${layerId}`. */
  layerHandlers: Record<string, LayerHandler[]> = {}
  /** The canvas element; the same object on every getCanvas() call so cursor writes stay visible. */
  canvas = { style: {} as Record<string, string> }
  /** Zoom that getSource(id).getClusterExpansionZoom resolves to; override per test with mockResolvedValue. */
  clusterZoom = vi.fn(async (_clusterId: number) => 7)
  private handlers: Record<string, (() => void)[]> = {}

  // Like the real map while its tiles load: false throughout. Sources and layers belong after 'style.load'.
  isStyleLoaded = vi.fn(() => false)
  on = vi.fn((event: string, layerOrHandler: string | (() => void), handler?: LayerHandler) => {
    if (typeof layerOrHandler === 'string') {
      ;(this.layerHandlers[`${event}:${layerOrHandler}`] ??= []).push(handler!)
    } else {
      ;(this.handlers[event] ??= []).push(layerOrHandler)
    }
    return this
  })
  addSource = vi.fn((id: string, spec: { data: unknown; [key: string]: unknown }) => {
    this.sources[id] = { data: spec.data }
    this.sourceSpecs[id] = spec
  })
  getSource = vi.fn((id: string) =>
    this.sources[id]
      ? {
          setData: (data: unknown) => (this.sources[id].data = data),
          getClusterExpansionZoom: (clusterId: number) => this.clusterZoom(clusterId),
        }
      : undefined,
  )
  /** Inserts before `beforeId` when that layer exists, else appends (MapLibre's order). */
  addLayer = vi.fn((layer: { id: string; paint: Record<string, unknown> }, beforeId?: string) => {
    const at = beforeId ? this.layers.findIndex((l) => l.id === beforeId) : -1
    if (at >= 0) this.layers.splice(at, 0, layer)
    else this.layers.push(layer)
  })
  removeLayer = vi.fn((id: string) => {
    this.layers = this.layers.filter((l) => l.id !== id)
  })
  removeSource = vi.fn((id: string) => {
    delete this.sources[id]
  })
  getLayer = vi.fn((id: string) => this.layers.find((l) => l.id === id))
  setFilter = vi.fn((id: string, filter: unknown) => {
    this.filters[id] = filter
  })
  getCanvas = vi.fn(() => this.canvas)

  /** What MapLibre does on setStyle: sources and layers are gone until 'style.load'. */
  resetStyle() {
    this.sources = {}
    this.sourceSpecs = {}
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
