import { act, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MockMap } from '../../test/maplibre-mock'
import VisitedMap, { CLUSTER_LAYER, COUNTRY_LAYER, COUNTRY_SOURCE, PLACE_LAYER, PLACE_SOURCE } from './VisitedMap'

const { loadCountryShapes } = vi.hoisted(() => ({ loadCountryShapes: vi.fn() }))
vi.mock('./countryShapes', () => ({ loadCountryShapes }))

/** The shared mock plus what the visited map uses: setFilter, layer-scoped click handlers, cluster zoom. */
vi.mock('maplibre-gl', async () => {
  const shared = (await import('../../test/maplibre-mock')).maplibreMock
  class VisitedMock extends shared.Map {
    filters: Record<string, unknown> = {}
    sourceSpecs: Record<string, any> = {}
    layerHandlers: Record<string, ((e: unknown) => void)[]> = {}
    easeTo = vi.fn()
    setFilter = vi.fn((id: string, filter: unknown) => {
      this.filters[id] = filter
    })
    getCanvas = () => ({ style: {} as Record<string, string> })
    clusterZoom = vi.fn(async () => 7)
    constructor(options: { container: HTMLElement; style: unknown }) {
      super(options)
      const baseOn = this.on.getMockImplementation()!
      this.on = vi.fn((event: string, a: unknown, b?: unknown) => {
        if (typeof a === 'string') (this.layerHandlers[`${event}:${a}`] ??= []).push(b as (e: unknown) => void)
        else baseOn(event, a as () => void)
        return this
      }) as never
      this.addLayer = vi.fn((layer: { id: string; paint: Record<string, unknown> }, beforeId?: string) => {
        const at = beforeId ? this.layers.findIndex((l) => l.id === beforeId) : -1
        if (at >= 0) this.layers.splice(at, 0, layer)
        else this.layers.push(layer)
      })
      const baseAdd = this.addSource.getMockImplementation()!
      this.addSource = vi.fn((id: string, spec: { data: unknown }) => {
        this.sourceSpecs[id] = spec
        baseAdd(id, spec)
      })
      this.getSource = vi.fn((id: string) =>
        this.sources[id]
          ? { setData: (data: unknown) => (this.sources[id].data = data), getClusterExpansionZoom: this.clusterZoom }
          : undefined,
      )
    }
  }
  return { ...shared, Map: VisitedMock }
})

const shapes = {
  type: 'FeatureCollection',
  features: [
    { type: 'Feature', properties: { code: 'PT', name: 'Portugal' }, geometry: { type: 'Polygon', coordinates: [] } },
  ],
}
const lisbon = { id: 'p1', name: 'Lisbon', lat: 38.72, lon: -9.14 }
const faro = { id: 'p2', name: 'Faro', lat: 37.02, lon: -7.93 }

async function mapReady() {
  await waitFor(() => expect(MockMap.instances.length).toBe(1))
}

/** The style of the (still tile-loading) map is ready: MapLibre fires 'style.load' while isStyleLoaded() stays false. */
async function styleLoad() {
  await act(async () => mapOf().emit('style.load'))
}

function mapOf() {
  return MockMap.instances[0] as MockMap & Record<string, any>
}

beforeEach(() => {
  MockMap.instances.length = 0
  loadCountryShapes.mockReset()
  loadCountryShapes.mockResolvedValue(shapes)
  document.documentElement.style.setProperty('--color-accent', 'ACCENT')
})

afterEach(() => {
  document.documentElement.removeAttribute('style')
  document.documentElement.removeAttribute('data-theme')
})

describe('VisitedMap', () => {
  it('fills exactly the given countries with the accent token', async () => {
    render(<VisitedMap countryCodes={['PT', 'ES']} places={[]} />)
    await mapReady()
    await styleLoad()
    await waitFor(() => expect(mapOf().sources[COUNTRY_SOURCE]).toBeDefined())
    const layer = mapOf().layers.find((l: { id: string }) => l.id === COUNTRY_LAYER)!
    expect(layer.filter).toEqual(['in', ['get', 'code'], ['literal', ['PT', 'ES']]])
    expect(layer.paint['fill-color']).toBe('ACCENT')
    expect(mapOf().sources[COUNTRY_SOURCE].data).toBe(shapes)
  })

  it('updates the filter when the codes change', async () => {
    const { rerender } = render(<VisitedMap countryCodes={['PT']} places={[]} />)
    await mapReady()
    await styleLoad()
    await waitFor(() => expect(mapOf().sources[COUNTRY_SOURCE]).toBeDefined())
    rerender(<VisitedMap countryCodes={['PT', 'FR']} places={[]} />)
    expect(mapOf().setFilter).toHaveBeenLastCalledWith(COUNTRY_LAYER, ['in', ['get', 'code'], ['literal', ['PT', 'FR']]])
  })

  it('fits the map to the places', async () => {
    render(<VisitedMap countryCodes={[]} places={[lisbon, faro]} />)
    await mapReady()
    expect(mapOf().fitBounds.mock.calls.at(-1)![0]).toEqual([
      [-9.14, 37.02],
      [-7.93, 38.72],
    ])
  })

  it('draws the country fill under the place layers when the shapes arrive late', async () => {
    let resolve!: (v: typeof shapes) => void
    loadCountryShapes.mockReturnValue(new Promise((r) => (resolve = r)))
    render(<VisitedMap countryCodes={['PT']} places={[lisbon]} />)
    await mapReady()
    await styleLoad()
    expect(mapOf().sources[PLACE_SOURCE]).toBeDefined()
    await act(async () => resolve(shapes))
    const ids = mapOf().layers.map((l: { id: string }) => l.id)
    expect(ids.indexOf(COUNTRY_LAYER)).toBeGreaterThanOrEqual(0)
    expect(ids.indexOf(COUNTRY_LAYER)).toBeLessThan(ids.indexOf(CLUSTER_LAYER))
    expect(ids.indexOf(COUNTRY_LAYER)).toBeLessThan(ids.indexOf(PLACE_LAYER))
  })

  it('requests the country shapes only when it mounts', async () => {
    expect(loadCountryShapes).not.toHaveBeenCalled()
    render(<VisitedMap countryCodes={[]} places={[]} />)
    await waitFor(() => expect(loadCountryShapes).toHaveBeenCalledTimes(1))
  })

  it('clusters the places and updates them when they change', async () => {
    const { rerender } = render(<VisitedMap countryCodes={[]} places={[lisbon, faro]} />)
    await mapReady()
    await styleLoad()
    expect(mapOf().sourceSpecs[PLACE_SOURCE]).toMatchObject({ cluster: true })
    expect(mapOf().sources[PLACE_SOURCE].data.features).toHaveLength(2)
    rerender(<VisitedMap countryCodes={[]} places={[faro]} />)
    expect(mapOf().sources[PLACE_SOURCE].data.features.map((f: any) => f.properties.id)).toEqual(['p2'])
  })

  it('calls onPlaceSelect with the clicked place', async () => {
    const onPlaceSelect = vi.fn()
    render(<VisitedMap countryCodes={[]} places={[lisbon, faro]} onPlaceSelect={onPlaceSelect} />)
    await mapReady()
    const [handler] = mapOf().layerHandlers[`click:${PLACE_LAYER}`]
    handler({ features: [{ properties: { id: 'p2' } }] })
    expect(onPlaceSelect).toHaveBeenCalledWith(faro)
  })

  it('zooms into a clicked cluster', async () => {
    render(<VisitedMap countryCodes={[]} places={[lisbon, faro]} />)
    await mapReady()
    await styleLoad()
    const [handler] = mapOf().layerHandlers[`click:${CLUSTER_LAYER}`]
    await act(async () => {
      await handler({ features: [{ properties: { cluster_id: 3 }, geometry: { type: 'Point', coordinates: [-8, 38] } }] })
    })
    expect(mapOf().clusterZoom).toHaveBeenCalledWith(3)
    expect(mapOf().easeTo).toHaveBeenCalledWith({ center: [-8, 38], zoom: 7 })
  })

  it('still shows the places when the country shapes cannot be loaded', async () => {
    loadCountryShapes.mockRejectedValue(new Error('offline'))
    render(<VisitedMap countryCodes={['PT']} places={[lisbon]} />)
    await mapReady()
    await styleLoad()
    await waitFor(() => expect(loadCountryShapes).toHaveBeenCalled())
    await act(async () => {})
    expect(mapOf().sources[COUNTRY_SOURCE]).toBeUndefined()
    expect(mapOf().sources[PLACE_SOURCE].data.features).toHaveLength(1)
  })

  it('adds nothing before style.load, then the countries and places although isStyleLoaded stays false', async () => {
    render(<VisitedMap countryCodes={['PT']} places={[lisbon]} />)
    await mapReady()
    await act(async () => {})
    expect(mapOf().isStyleLoaded()).toBe(false)
    expect(mapOf().addSource).not.toHaveBeenCalled()
    await styleLoad()
    expect(mapOf().isStyleLoaded()).toBe(false)
    expect(mapOf().sources[COUNTRY_SOURCE]).toBeDefined()
    expect(mapOf().sources[PLACE_SOURCE].data.features).toHaveLength(1)
  })

  it('rebuilds the style on a theme change and draws the current places at its style.load', async () => {
    const { rerender } = render(<VisitedMap countryCodes={['PT']} places={[lisbon]} />)
    await mapReady()
    await styleLoad()
    await act(async () => {
      document.documentElement.dataset.theme = 'dark'
    })
    expect(mapOf().setStyle.mock.calls.at(-1)![1]).toEqual({ diff: false })
    mapOf().resetStyle()
    const adds = mapOf().addSource.mock.calls.length
    rerender(<VisitedMap countryCodes={['PT']} places={[lisbon, faro]} />)
    expect(mapOf().addSource.mock.calls.length).toBe(adds)
    await styleLoad()
    expect(mapOf().sources[COUNTRY_SOURCE]).toBeDefined()
    expect(mapOf().sources[PLACE_SOURCE].data.features).toHaveLength(2)
  })
})
