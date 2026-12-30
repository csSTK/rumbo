import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import userEvent from '@testing-library/user-event'
import { MockMap } from '../../test/maplibre-mock'
import TripMap, { type MapMarker } from './TripMap'

vi.mock('maplibre-gl', async () => (await import('../../test/maplibre-mock')).maplibreMock)

const lisbon: MapMarker = { id: 'a', name: 'Lisbon', lngLat: [-9.14, 38.72], destination: false }
const faro: MapMarker = { id: 'b', name: 'Faro', lngLat: [-7.93, 37.02], destination: true }

beforeEach(() => {
  MockMap.instances.length = 0
  const root = document.documentElement
  root.style.setProperty('--color-map-land', 'LAND')
  root.style.setProperty('--color-map-water', 'WATER')
  root.style.setProperty('--color-map-road', 'ROAD')
  root.style.setProperty('--color-accent', 'ACCENT')
  root.style.setProperty('--color-ink-muted', 'MUTED')
})

afterEach(() => {
  vi.restoreAllMocks()
  document.documentElement.removeAttribute('style')
  document.documentElement.removeAttribute('data-theme')
})

describe('TripMap', () => {
  it('draws one labelled marker per stop and flags the destination', () => {
    render(<TripMap markers={[lisbon, faro]} />)
    expect(screen.getByRole('img', { name: 'Lisbon' })).not.toHaveAttribute('data-destination')
    expect(screen.getByRole('img', { name: 'Faro' })).toHaveAttribute('data-destination')
  })

  it('marks the active marker so it gets the highlight style', () => {
    render(<TripMap markers={[lisbon, { ...faro, destination: false, stay: true, active: true }]} />)
    expect(screen.getByRole('img', { name: 'Faro' })).toHaveAttribute('data-active')
    expect(screen.getByRole('img', { name: 'Lisbon' })).not.toHaveAttribute('data-active')
  })

  it('replaces markers when the stops change', () => {
    const { rerender } = render(<TripMap markers={[lisbon, faro]} />)
    rerender(<TripMap markers={[faro]} />)
    expect(screen.queryByRole('img', { name: 'Lisbon' })).not.toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Faro' })).toBeInTheDocument()
  })

  it('marks proposed markers so they get the distinct style', () => {
    render(<TripMap markers={[lisbon, { ...faro, name: 'Faro?', destination: false, proposed: true }]} />)
    expect(screen.getByRole('img', { name: 'Faro?' })).toHaveAttribute('data-proposed')
    expect(screen.getByRole('img', { name: 'Lisbon' })).not.toHaveAttribute('data-proposed')
  })

  it('fits the map to the markers', () => {
    render(<TripMap markers={[lisbon, faro]} />)
    const [bounds] = MockMap.instances[0].fitBounds.mock.calls.at(-1)!
    expect(bounds).toEqual([
      [-9.14, 37.02],
      [-7.93, 38.72],
    ])
  })

  it('keeps markers above a bottom sheet: bottom padding follows the sheet height', () => {
    const { rerender } = render(<TripMap markers={[lisbon, faro]} inset={{ bottom: 300, left: 0 }} />)
    const map = MockMap.instances[0]
    const first = map.fitBounds.mock.calls.at(-1)![1].padding
    expect(first.bottom).toBeGreaterThanOrEqual(300)
    expect(first.left).toBe(48)

    rerender(<TripMap markers={[lisbon, faro]} inset={{ bottom: 600, left: 0 }} />)
    const second = map.easeTo.mock.calls.at(-1)![0].padding
    expect(second.bottom).toBeGreaterThanOrEqual(600)
    expect(second.bottom).toBeGreaterThan(first.bottom)
  })

  it('slides the content inset on a sheet snap without refitting or re-zooming', () => {
    const { rerender } = render(<TripMap markers={[lisbon, faro]} inset={{ bottom: 300, left: 0 }} />)
    const map = MockMap.instances[0]
    const fits = map.fitBounds.mock.calls.length
    rerender(<TripMap markers={[lisbon, faro]} inset={{ bottom: 600, left: 0 }} />)
    expect(map.fitBounds.mock.calls).toHaveLength(fits)
    expect(map.easeTo).toHaveBeenCalledTimes(1)
    expect(map.easeTo.mock.calls[0][0]).not.toHaveProperty('zoom')
    rerender(<TripMap markers={[lisbon, faro, { ...lisbon, id: 'x', lngLat: [0, 45] }]} inset={{ bottom: 600, left: 0 }} />)
    expect(map.fitBounds.mock.calls).toHaveLength(fits + 1)
  })

  it('refits with the new padding instead of easing while a fit is still animating', () => {
    const { rerender } = render(<TripMap markers={[lisbon, faro]} inset={{ bottom: 300, left: 0 }} />)
    const map = MockMap.instances[0]
    map.moving = true
    map.fitBounds.mockClear()
    rerender(<TripMap markers={[lisbon, faro]} inset={{ bottom: 600, left: 0 }} />)
    expect(map.easeTo).not.toHaveBeenCalled()
    expect(map.fitBounds).toHaveBeenCalledTimes(1)
    expect(map.fitBounds.mock.calls[0][1].padding.bottom).toBeGreaterThan(300)
  })

  it('eases the inset with duration 0 under prefers-reduced-motion', () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('reduce'), addEventListener() {}, removeEventListener() {} }))
    const { rerender } = render(<TripMap markers={[lisbon, faro]} inset={{ bottom: 300, left: 0 }} />)
    rerender(<TripMap markers={[lisbon, faro]} inset={{ bottom: 600, left: 0 }} />)
    expect(MockMap.instances[0].easeTo.mock.calls.at(-1)![0]).toMatchObject({ duration: 0 })
    vi.unstubAllGlobals()
  })

  it('caps the padding on a small map so a visible band remains', () => {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500)
    render(<TripMap markers={[lisbon, faro]} inset={{ bottom: 400, left: 0 }} />)
    const { top, bottom } = MockMap.instances[0].fitBounds.mock.calls.at(-1)![1].padding
    expect(top + bottom).toBeLessThan(500)
  })

  it('keeps markers right of the desktop side panel: left padding follows the panel width', () => {
    render(<TripMap markers={[lisbon, faro]} inset={{ bottom: 0, left: 400 }} />)
    const padding = MockMap.instances[0].fitBounds.mock.calls.at(-1)![1].padding
    expect(padding.left).toBeGreaterThanOrEqual(400)
    expect(padding.bottom).toBe(96)
  })

  it('fits to the route geometry too, so a leg that bulges outside the stops stays in view', () => {
    const route = { id: 'r', computed: true, coordinates: [[-9.14, 38.72], [-12, 41], [-7.93, 37.02]] as [number, number][] }
    render(<TripMap markers={[lisbon, faro]} routes={[route]} />)
    expect(MockMap.instances[0].fitBounds.mock.calls.at(-1)![0]).toEqual([
      [-12, 37.02],
      [-7.93, 41],
    ])
  })

  it('eases to the larger left padding when the desktop panel widens', () => {
    const { rerender } = render(<TripMap markers={[lisbon, faro]} inset={{ bottom: 0, left: 400 }} />)
    const map = MockMap.instances[0]
    const before = map.fitBounds.mock.calls.at(-1)![1].padding.left
    rerender(<TripMap markers={[lisbon, faro]} inset={{ bottom: 0, left: 800 }} />)
    expect(map.easeTo.mock.calls.at(-1)![0].padding.left).toBeGreaterThanOrEqual(800)
    expect(map.easeTo.mock.calls.at(-1)![0].padding.left).toBeGreaterThan(before)
  })

  it('keeps the view when POI search results are added to the stops', () => {
    const poi: MapMarker = { id: 'p', name: 'Campsite', lngLat: [-20, 60], destination: false, poi: true }
    const { rerender } = render(<TripMap markers={[lisbon, faro]} />)
    const map = MockMap.instances[0]
    const callsBefore = map.fitBounds.mock.calls.length
    const boundsBefore = map.fitBounds.mock.calls.at(-1)![0]

    rerender(<TripMap markers={[lisbon, faro, poi]} />)

    expect(screen.getByRole('img', { name: 'Campsite' })).toHaveAttribute('data-poi')
    expect(map.fitBounds.mock.calls).toHaveLength(callsBefore)
    expect(map.fitBounds.mock.calls.at(-1)![0]).toEqual(boundsBefore)
  })

  it('makes a selectable marker a keyboard-reachable button that calls onSelect', async () => {
    const onSelect = vi.fn()
    render(<TripMap markers={[lisbon, { ...faro, poi: true, destination: false, onSelect }]} />)
    expect(screen.getByRole('img', { name: 'Lisbon' })).not.toHaveAttribute('tabindex')
    const button = screen.getByRole('button', { name: 'Faro' })
    expect(button).toHaveAttribute('tabindex', '0')
    await userEvent.click(button)
    expect(onSelect).toHaveBeenCalledTimes(1)
    button.focus()
    await userEvent.keyboard('{Enter}')
    await userEvent.keyboard(' ')
    expect(onSelect).toHaveBeenCalledTimes(3)
  })

  it('does not move the view for POI results alone', () => {
    const poi: MapMarker = { id: 'p', name: 'Campsite', lngLat: [-20, 60], destination: false, poi: true }
    render(<TripMap markers={[poi]} />)
    expect(MockMap.instances[0].fitBounds).not.toHaveBeenCalled()
  })

  it('builds the style from the map color tokens and rebuilds it when the theme changes', async () => {
    render(<TripMap markers={[lisbon]} />)
    const map = MockMap.instances[0]
    const style = map.options.style as { layers: { id: string; paint: Record<string, string> }[] }
    expect(style.layers.find((l) => l.id === 'land')!.paint['background-color']).toBe('LAND')

    await act(async () => {
      document.documentElement.style.setProperty('--color-map-land', 'DARKLAND')
      document.documentElement.dataset.theme = 'dark'
    })
    const next = map.setStyle.mock.calls.at(-1)![0] as typeof style
    expect(next.layers.find((l) => l.id === 'land')!.paint['background-color']).toBe('DARKLAND')
  })

  it('draws route lines in the accent color, dashed in muted for uncomputed legs', () => {
    render(
      <TripMap
        markers={[lisbon, faro]}
        routes={[
          { id: 'a-b', coordinates: [[-9.14, 38.72], [-8, 38], [-7.93, 37.02]], computed: true },
          { id: 'b-c', coordinates: [[-7.93, 37.02], [-7, 37]], computed: false },
        ]}
      />,
    )
    const map = MockMap.instances[0]
    map.emit('style.load')
    expect(map.sources.route.data.features).toHaveLength(2)
    const solid = map.layers.find((l) => l.id === 'route-line')!
    const dashed = map.layers.find((l) => l.id === 'route-line-estimate')!
    expect(solid.paint['line-color']).toBe('ACCENT')
    expect(dashed.paint['line-color']).toBe('MUTED')
    expect(dashed.paint['line-dasharray']).toBeDefined()
  })

  it('updates the route data when the legs change and re-adds layers after a restyle', async () => {
    const { rerender } = render(<TripMap markers={[lisbon]} routes={[]} />)
    const map = MockMap.instances[0]
    map.emit('style.load')
    rerender(
      <TripMap markers={[lisbon]} routes={[{ id: 'x', coordinates: [[0, 0], [1, 1]], computed: true }]} />,
    )
    expect(map.sources.route.data.features).toHaveLength(1)
    map.resetStyle()
    expect(map.layers).toHaveLength(0)
    map.emit('style.load')
    expect(map.layers.map((l) => l.id)).toContain('route-line')
    expect(map.sources.route.data.features).toHaveLength(1)
  })

  it('removes the map on unmount', () => {
    const { unmount } = render(<TripMap markers={[]} />)
    unmount()
    expect(MockMap.instances[0].remove).toHaveBeenCalled()
  })
})

describe('TripMap fitBbox', () => {
  const stay: MapMarker = { id: 'st', name: 'Hamburg', lngLat: [10, 53.55], destination: false, stay: true }

  it('fits to the bbox while there are no stops', () => {
    render(<TripMap markers={[stay]} fitBbox={[9.7, 53.4, 10.3, 53.7]} />)
    const [bounds] = MockMap.instances[0].fitBounds.mock.calls.at(-1)!
    expect(bounds).toEqual([
      [9.7, 53.4],
      [10.3, 53.7],
    ])
  })

  it('keeps fitting the stops when there are some', () => {
    render(<TripMap markers={[stay, lisbon, faro]} fitBbox={[9.7, 53.4, 10.3, 53.7]} />)
    const [bounds] = MockMap.instances[0].fitBounds.mock.calls.at(-1)!
    expect(bounds).toEqual([
      [-9.14, 37.02],
      [-7.93, 38.72],
    ])
  })

  it('ignores a fitBbox that crosses the antimeridian and fits the stop points', () => {
    render(<TripMap markers={[stay]} fitBbox={[170, 53.4, -170, 53.7]} />)
    const [bounds] = MockMap.instances[0].fitBounds.mock.calls.at(-1)!
    expect(bounds).toEqual([
      [10, 53.55],
      [10, 53.55],
    ])
  })

  it('ignores a focusBbox that crosses the antimeridian and keeps fitting the stops', () => {
    render(<TripMap markers={[stay, lisbon, faro]} focusBbox={[170, 53.4, -170, 53.7]} />)
    const [bounds] = MockMap.instances[0].fitBounds.mock.calls.at(-1)!
    expect(bounds).toEqual([
      [-9.14, 37.02],
      [-7.93, 38.72],
    ])
  })

  it('fits the single stay point as before without a bbox', () => {
    render(<TripMap markers={[stay]} />)
    const [bounds] = MockMap.instances[0].fitBounds.mock.calls.at(-1)!
    expect(bounds).toEqual([
      [10, 53.55],
      [10, 53.55],
    ])
  })
})

describe('TripMap focusBbox', () => {
  const stay: MapMarker = { id: 'st', name: 'Hamburg', lngLat: [10, 53.55], destination: false, stay: true }

  it('fits to the focus box even while there are stops, and back to the stops without it', () => {
    const { rerender } = render(<TripMap markers={[stay, lisbon, faro]} focusBbox={[9.7, 53.4, 10.3, 53.7]} />)
    expect(MockMap.instances[0].fitBounds.mock.calls.at(-1)![0]).toEqual([
      [9.7, 53.4],
      [10.3, 53.7],
    ])
    rerender(<TripMap markers={[stay, lisbon, faro]} focusBbox={null} />)
    expect(MockMap.instances[0].fitBounds.mock.calls.at(-1)![0]).toEqual([
      [-9.14, 37.02],
      [-7.93, 38.72],
    ])
  })

  it('moves without animation under prefers-reduced-motion', () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('reduce'), addEventListener() {}, removeEventListener() {} }))
    render(<TripMap markers={[stay, lisbon]} focusBbox={[9.7, 53.4, 10.3, 53.7]} />)
    expect(MockMap.instances[0].fitBounds.mock.calls.at(-1)![1]).toMatchObject({ animate: false })
    vi.unstubAllGlobals()
  })
})

describe('TripMap covered selectable markers', () => {
  it('lets a tap pass through a plain marker that sits on a selectable one', () => {
    const select = vi.fn()
    const stay: MapMarker = { id: 'st', name: 'Lisbon, 2 nights', lngLat: [-9.14, 38.72], destination: false, stay: true, onSelect: select }
    render(<TripMap markers={[stay, lisbon, faro]} />)
    expect(screen.getByRole('img', { name: 'Lisbon' })).toHaveAttribute('data-covers-selectable')
    expect(screen.getByRole('img', { name: 'Faro' })).not.toHaveAttribute('data-covers-selectable')
    expect(screen.getByRole('button', { name: 'Lisbon, 2 nights' })).not.toHaveAttribute('data-covers-selectable')
  })
})

describe('TripMap focus after a rebuild', () => {
  const pinOf = (active = false): MapMarker => ({ id: 'stay-1', name: 'Lisbon, 2 nights', lngLat: [-9.14, 38.72], destination: false, stay: true, onSelect: () => {}, ...(active ? { active: true } : {}) })

  it('puts focus back on the rebuilt pin without scrolling the map', () => {
    const { rerender } = render(<TripMap markers={[pinOf(), faro]} />)
    const old = screen.getByRole('button', { name: 'Lisbon, 2 nights' })
    old.focus()
    expect(old).toHaveFocus()
    const focus = vi.spyOn(HTMLElement.prototype, 'focus')
    rerender(<TripMap markers={[pinOf(true), faro]} />)
    const fresh = screen.getByRole('button', { name: 'Lisbon, 2 nights' })
    expect(fresh).not.toBe(old)
    expect(fresh).toHaveFocus()
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })
  })

  it('leaves focus where something else took it', () => {
    const { rerender } = render(
      <>
        <TripMap markers={[pinOf(), faro]} />
        <button type="button">card</button>
      </>,
    )
    screen.getByRole('button', { name: 'Lisbon, 2 nights' }).focus()
    screen.getByRole('button', { name: 'card' }).focus()
    rerender(
      <>
        <TripMap markers={[pinOf(true), faro]} />
        <button type="button">card</button>
      </>,
    )
    expect(screen.getByRole('button', { name: 'card' })).toHaveFocus()
  })

  it('does not move focus that was never on a pin', () => {
    const { rerender } = render(<TripMap markers={[pinOf(), faro]} />)
    rerender(<TripMap markers={[pinOf(true), faro]} />)
    expect(document.body).toHaveFocus()
  })
})

describe('TripMap transport', () => {
  const flight = {
    id: 'f', kind: 'flight' as const, number: 'LH720',
    segments: [[[9.99, 53.63], [60, 60], [116.4, 40.08]]] as [number, number][][],
    mid: [60, 60] as [number, number], from: [9.99, 53.63] as [number, number], to: [116.4, 40.08] as [number, number],
  }
  const train = {
    id: 't', kind: 'train' as const, number: 'ICE 1',
    segments: [[[9.99, 53.63], [11.58, 48.14]]] as [number, number][][],
    mid: [10.8, 50.9] as [number, number], from: [9.99, 53.63] as [number, number], to: [11.58, 48.14] as [number, number],
  }

  it('draws an arc layer for flights and a dashed line layer for trains, with number labels', () => {
    render(<TripMap markers={[]} transport={[flight, train]} />)
    const map = MockMap.instances[0]
    map.emit('style.load')
    const features = map.sources.transport.data.features
    expect(features.filter((f: any) => f.geometry.type === 'MultiLineString')).toHaveLength(2)
    expect(features.filter((f: any) => f.geometry.type === 'Point').map((f: any) => f.properties.label)).toEqual(['LH720', 'ICE 1'])
    const arc = map.layers.find((l) => l.id === 'transport-arc')!
    const line = map.layers.find((l) => l.id === 'transport-line')!
    expect(arc.filter).toEqual(['==', ['get', 'kind'], 'flight'])
    expect(arc.paint['line-dasharray']).toBeUndefined()
    expect(line.paint['line-dasharray']).toBeDefined()
    expect(map.layers.map((l) => l.id)).toContain('transport-label')
  })

  it('updates the transport data when the shown transport changes', () => {
    const { rerender } = render(<TripMap markers={[]} transport={[flight, train]} />)
    const map = MockMap.instances[0]
    map.emit('style.load')
    rerender(<TripMap markers={[]} transport={[train]} />)
    expect(map.sources.transport.data.features.filter((f: any) => f.geometry.type === 'MultiLineString')).toHaveLength(1)
  })

  it('includes both endpoints of the transport in the fitted bounds', () => {
    render(<TripMap markers={[lisbon]} transport={[flight]} />)
    const [bounds] = MockMap.instances[0].fitBounds.mock.calls.at(-1)!
    expect(bounds).toEqual([
      [-9.14, 38.72],
      [116.4, 53.63],
    ])
  })

  it('fits transport alone when there are no stops', () => {
    render(<TripMap markers={[]} transport={[flight]} />)
    const [bounds] = MockMap.instances[0].fitBounds.mock.calls.at(-1)!
    expect(bounds).toEqual([
      [9.99, 40.08],
      [116.4, 53.63],
    ])
  })

  describe('trip origin', () => {
    const home: MapMarker = { id: 'home-h', name: 'Start and end: Hamburg', lngLat: [10, 53.5], destination: false, home: true }

    it('draws a home pin that is not a coral destination', () => {
      render(<TripMap markers={[lisbon, home]} />)
      const pin = screen.getByRole('img', { name: 'Start and end: Hamburg' })
      expect(pin).toHaveAttribute('data-home')
      expect(pin).not.toHaveAttribute('data-destination')
    })

    it('fits the overview to the stops and the origin', () => {
      render(<TripMap markers={[lisbon, faro, home]} />)
      const [bounds] = MockMap.instances[0].fitBounds.mock.calls.at(-1)!
      expect(bounds).toEqual([
        [-9.14, 37.02],
        [10, 53.5],
      ])
    })

    it('fits a stay-only overview to the stay and the origin, not the origin alone', () => {
      const stay: MapMarker = { id: 'st', name: 'Lisbon stay', lngLat: [-9.14, 38.72], destination: false, stay: true }
      render(<TripMap markers={[stay, home]} />)
      const [bounds] = MockMap.instances[0].fitBounds.mock.calls.at(-1)!
      expect(bounds).toEqual([
        [-9.14, 38.72],
        [10, 53.5],
      ])
    })

    it('fits to the origin alone when there are no stops', () => {
      render(<TripMap markers={[home]} />)
      const [bounds] = MockMap.instances[0].fitBounds.mock.calls.at(-1)!
      expect(bounds).toEqual([
        [10, 53.5],
        [10, 53.5],
      ])
    })
  })
})

describe('TripMap antimeridian fit', () => {
  it('fits Tokyo and Los Angeles the short way across the antimeridian', () => {
    const tokyo: MapMarker = { id: 'tyo', name: 'Tokyo', lngLat: [139.69, 35.68], destination: true }
    const la: MapMarker = { id: 'la', name: 'Los Angeles', lngLat: [-118.24, 34.05], destination: true }
    render(<TripMap markers={[tokyo, la]} />)
    const [bounds] = MockMap.instances[0].fitBounds.mock.calls.at(-1)!
    expect(bounds[0][0]).toBeCloseTo(139.69)
    expect(bounds[1][0]).toBeCloseTo(241.76)
  })
})

describe('TripMap style readiness', () => {
  const route = (id: string) => ({ id, coordinates: [[0, 0], [1, 1]] as [number, number][], computed: true })

  it('adds nothing before style.load, and the sources and layers once it fired while tiles still load', () => {
    render(<TripMap markers={[lisbon]} routes={[route('a')]} />)
    const map = MockMap.instances[0]
    expect(map.isStyleLoaded()).toBe(false)
    expect(map.addSource).not.toHaveBeenCalled()
    map.emit('style.load')
    expect(map.isStyleLoaded()).toBe(false)
    expect(map.sources.route.data.features).toHaveLength(1)
    expect(map.layers.map((l) => l.id)).toContain('route-line')
  })

  it('sends data that changes after style.load to the sources', () => {
    const { rerender } = render(<TripMap markers={[lisbon]} routes={[route('a')]} />)
    const map = MockMap.instances[0]
    map.emit('style.load')
    rerender(<TripMap markers={[lisbon]} routes={[route('a'), route('b')]} />)
    expect(map.sources.route.data.features).toHaveLength(2)
  })

  it('rebuilds the style on a theme change and draws the current data at its style.load, not before', async () => {
    const { rerender } = render(<TripMap markers={[lisbon]} routes={[route('a')]} />)
    const map = MockMap.instances[0]
    map.emit('style.load')
    await act(async () => {
      document.documentElement.dataset.theme = 'dark'
    })
    expect(map.setStyle.mock.calls.at(-1)![1]).toEqual({ diff: false })
    map.resetStyle()
    const adds = map.addSource.mock.calls.length
    rerender(<TripMap markers={[lisbon]} routes={[route('a'), route('b')]} />)
    expect(map.addSource.mock.calls.length).toBe(adds)
    map.emit('style.load')
    expect(map.sources.route.data.features).toHaveLength(2)
    expect(map.layers.map((l) => l.id)).toContain('route-line')
  })
})
