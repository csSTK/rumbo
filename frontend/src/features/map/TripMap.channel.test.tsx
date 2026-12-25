import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MockMap, MockMarker } from '../../test/maplibre-mock'
import { flyTo, getSnapshot, resetMapChannel, setPlaceMarkers, setPreview, type MapPreview } from '../assistant/mapChannel'
import TripMap, { type MapMarker } from './TripMap'

vi.mock('maplibre-gl', async () => (await import('../../test/maplibre-mock')).maplibreMock)

const lisbon: MapMarker = { id: 'a', name: 'Lisbon', lngLat: [-9.14, 38.72], destination: false }
const porto: MapMarker = { id: 'b', name: 'Porto', lngLat: [-8.61, 41.15], destination: false }
const preview: MapPreview = {
  added: [{ lat: 37, lon: -8, name: 'Faro' }],
  removed: ['a'],
  movedIds: ['b'],
  routes: [{ type: 'LineString', coordinates: [[-9, 38], [-8, 39]] }],
}

function reduced(on: boolean) {
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: on && q.includes('reduce'),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }))
}

beforeEach(() => {
  MockMap.instances.length = 0
  reduced(false)
})
afterEach(() => {
  act(() => resetMapChannel())
  vi.unstubAllGlobals()
})

describe('TripMap assistant channel', () => {
  it('adds preview layers, ghost markers and a fading marker, and removes them on null', () => {
    render(<TripMap markers={[lisbon, porto]} />)
    const map = MockMap.instances[0]
    map.emit('style.load')
    act(() => setPreview(preview))
    expect(map.sources.preview.data.features.length).toBe(1)
    expect(map.layers.map((l) => l.id)).toContain('preview-route')
    expect(screen.getByRole('img', { name: 'Porto (would move)' })).toHaveAttribute('data-preview-moved')
    expect(screen.getByRole('img', { name: 'Lisbon (would be removed)' })).not.toHaveAttribute('data-preview-moved')
    expect(screen.getByRole('img', { name: /Faro/ })).toHaveAttribute('data-preview-added')
    expect(screen.getByRole('img', { name: 'Lisbon (would be removed)' })).toHaveAttribute('data-preview-removed')

    act(() => setPreview(null))
    expect(map.sources.preview).toBeUndefined()
    expect(map.layers.map((l) => l.id)).not.toContain('preview-route')
    expect(screen.queryByRole('img', { name: /Faro/ })).not.toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Lisbon' })).not.toHaveAttribute('data-preview-removed')
    expect(screen.getByRole('img', { name: 'Porto' })).not.toHaveAttribute('data-preview-moved')
    expect(screen.queryByRole('img', { name: /would/ })).not.toBeInTheDocument()
  })

  it('gives preview ghosts and faded stops their opacity through the marker, and resets it', () => {
    document.documentElement.style.setProperty('--opacity-ghost', '0.8')
    document.documentElement.style.setProperty('--opacity-faded', '0.3')
    MockMarker.instances.length = 0
    render(<TripMap markers={[lisbon, porto]} />)
    const of = (label: RegExp | string) => MockMarker.instances.find((m) => new RegExp(label).test(m.element.getAttribute('aria-label') ?? ''))
    expect(of('^Lisbon$')?.opacity).toBeUndefined()
    act(() => setPreview(preview))
    expect(of('Faro')?.opacity).toBe('0.8')
    expect(of('would be removed')?.opacity).toBe('0.3')
    expect(of('^Porto')?.opacity).toBeUndefined()
    act(() => setPreview(null))
    expect(MockMarker.instances.find((m) => m.element.getAttribute('data-marker-id') === 'a')?.opacity).toBeUndefined()
    document.documentElement.style.removeProperty('--opacity-ghost')
    document.documentElement.style.removeProperty('--opacity-faded')
  })

  it('labels removed and moved stops whether the markers or the preview change first', () => {
    const { rerender } = render(<TripMap markers={[]} />)
    act(() => setPreview(preview))
    rerender(<TripMap markers={[lisbon, porto]} />)
    expect(screen.getByRole('img', { name: 'Lisbon (would be removed)' })).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Porto (would move)' })).toBeInTheDocument()
    // markers rebuilt while the preview stays
    rerender(<TripMap markers={[{ ...lisbon }, { ...porto }]} />)
    expect(screen.getByRole('img', { name: 'Lisbon (would be removed)' })).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Porto (would move)' })).toBeInTheDocument()
    act(() => setPreview(null))
    expect(screen.getByRole('img', { name: 'Lisbon' })).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Porto' })).toBeInTheDocument()
  })

  it('redraws the preview layers after a restyle', () => {
    render(<TripMap markers={[lisbon]} />)
    const map = MockMap.instances[0]
    map.emit('style.load')
    act(() => setPreview(preview))
    map.resetStyle()
    map.emit('style.load')
    expect(map.layers.map((l) => l.id)).toContain('preview-route')
  })

  it('draws place markers and clears them', () => {
    render(<TripMap markers={[lisbon]} />)
    act(() => setPlaceMarkers([{ id: 'p', name: 'Cafe Sol', lat: 38, lon: -9 }]))
    expect(screen.getByRole('img', { name: 'Cafe Sol' })).toHaveAttribute('data-place')
    act(() => setPlaceMarkers(null))
    expect(screen.queryByRole('img', { name: 'Cafe Sol' })).not.toBeInTheDocument()
  })

  it('flies to the point, and jumps under reduced motion', () => {
    render(<TripMap markers={[lisbon]} />)
    const map = MockMap.instances[0]
    act(() => flyTo({ lat: 38, lon: -9 }))
    expect(map.flyTo).toHaveBeenCalledTimes(1)
    expect(map.flyTo.mock.calls[0][0].center).toEqual([-9, 38])
    expect(map.jumpTo).not.toHaveBeenCalled()
    reduced(true)
    act(() => flyTo({ lat: 40, lon: -8 }))
    expect(map.jumpTo.mock.calls[0][0].center).toEqual([-8, 40])
    expect(map.flyTo).toHaveBeenCalledTimes(1)
  })

  it('ignores a fly-to that was requested before the map mounted', () => {
    flyTo({ lat: 1, lon: 1 })
    render(<TripMap markers={[lisbon]} />)
    expect(MockMap.instances[0].flyTo).not.toHaveBeenCalled()
  })

  it('redraws the current place markers and preview when the map remounts', () => {
    const first = render(<TripMap markers={[lisbon]} />)
    act(() => {
      setPlaceMarkers([{ id: 'p', name: 'Cafe Sol', lat: 38, lon: -9 }])
      setPreview(preview)
    })
    first.unmount()
    expect(getSnapshot().preview).toBe(preview)
    render(<TripMap markers={[lisbon]} />)
    const map = MockMap.instances[1]
    map.emit('style.load')
    expect(screen.getByRole('img', { name: 'Cafe Sol' })).toHaveAttribute('data-place')
    expect(screen.getByRole('img', { name: /Faro/ })).toHaveAttribute('data-preview-added')
    expect(map.layers.map((l) => l.id)).toContain('preview-route')
  })
})
