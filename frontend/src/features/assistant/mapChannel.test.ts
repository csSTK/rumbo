import { afterEach, describe, expect, it, vi } from 'vitest'
import { flyTo, getSnapshot, resetMapChannel, setPlaceMarkers, setPreview, subscribe, type MapPreview } from './mapChannel'

const preview: MapPreview = {
  added: [{ lat: 1, lon: 2, name: 'Cafe' }],
  removed: ['s1'],
  moved: [{ from: { lat: 1, lon: 1 }, to: { lat: 2, lon: 2 } }],
  routes: [{ type: 'LineString', coordinates: [[1, 1], [2, 2]] }],
}

afterEach(() => resetMapChannel())

describe('mapChannel', () => {
  it('starts empty', () => {
    expect(getSnapshot()).toEqual({ fly: null, places: null, preview: null })
  })

  it('notifies subscribers on every change and stops after unsubscribe', () => {
    const listener = vi.fn()
    const off = subscribe(listener)
    flyTo({ lat: 1, lon: 2 })
    setPreview(preview)
    expect(listener).toHaveBeenCalledTimes(2)
    off()
    setPreview(null)
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('gives each flyTo a new sequence number, even for the same point', () => {
    flyTo({ lat: 1, lon: 2 })
    const first = getSnapshot().fly!
    flyTo({ lat: 1, lon: 2 })
    expect(getSnapshot().fly!.seq).toBeGreaterThan(first.seq)
    expect(getSnapshot().fly!.point).toEqual({ lat: 1, lon: 2 })
  })

  it('sets and clears place markers; an empty list clears too', () => {
    setPlaceMarkers([{ id: 'p', name: 'A', lat: 1, lon: 2 }])
    expect(getSnapshot().places).toHaveLength(1)
    setPlaceMarkers([])
    expect(getSnapshot().places).toBeNull()
    setPlaceMarkers([{ id: 'p', name: 'A', lat: 1, lon: 2 }])
    setPlaceMarkers(null)
    expect(getSnapshot().places).toBeNull()
  })

  it('sets and clears the preview', () => {
    setPreview(preview)
    expect(getSnapshot().preview).toBe(preview)
    setPreview(null)
    expect(getSnapshot().preview).toBeNull()
  })

  it('returns a stable snapshot between changes', () => {
    expect(getSnapshot()).toBe(getSnapshot())
  })

  it('reset clears everything', () => {
    flyTo({ lat: 1, lon: 2 })
    setPreview(preview)
    setPlaceMarkers([{ id: 'p', name: 'A', lat: 1, lon: 2 }])
    resetMapChannel()
    expect(getSnapshot()).toEqual({ fly: null, places: null, preview: null })
  })
})
