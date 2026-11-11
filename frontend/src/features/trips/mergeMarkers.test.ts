import { describe, expect, it } from 'vitest'
import type { MapMarker } from '../map/TripMap'
import { mergeMarkers } from './mergeMarkers'

const marker = (id: string, name = id, extra: Partial<MapMarker> = {}): MapMarker => ({
  id,
  name,
  lngLat: [-9, 38],
  destination: false,
  ...extra,
})

describe('mergeMarkers', () => {
  it('keeps every marker when the ids are distinct, in list order', () => {
    expect(mergeMarkers([marker('a')], [marker('b')], [marker('c')]).map((m) => m.id)).toEqual(['a', 'b', 'c'])
  })

  it('shows a place once when the same charger is in two lists', () => {
    const merged = mergeMarkers([marker('s1')], [marker('poi-ionity', 'Ionity Sintra', { poi: true })], [marker('poi-ionity', 'Ionity Sintra', { poi: true })])
    expect(merged.map((m) => m.id)).toEqual(['s1', 'poi-ionity'])
  })

  it('keeps the first marker for a repeated id, including within one list', () => {
    const merged = mergeMarkers([marker('p1', 'First', { poi: true }), marker('p1', 'Second', { poi: true })], [marker('p1', 'Third')])
    expect(merged).toEqual([marker('p1', 'First', { poi: true })])
  })

  it('returns an empty list for no markers', () => {
    expect(mergeMarkers([], [])).toEqual([])
  })
})
