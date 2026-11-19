import { describe, expect, it } from 'vitest'
import type { MapMarker } from '../map/TripMap'
import type { Lodging, Stay } from './api'
import { renderWithI18n } from '../../test/renderWithI18n'
import { lodgingMarkers, mergeMarkers, stayMarkers } from './mergeMarkers'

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

describe('stayMarkers', () => {
  it('makes one stay marker per stay, keyed apart from stop ids', () => {
    const stays = [
      { id: 'A', nights: 2, place: { id: 'p1', name: 'Lisbon', longitude: -9.1, latitude: 38.7, country_code: 'PT' } },
      { id: 'B', nights: 1, place: { id: 'p2', name: 'Porto', longitude: -8.6, latitude: 41.1, country_code: 'PT' } },
    ] as unknown as Stay[]
    expect(stayMarkers(stays)).toEqual([
      { id: 'stay-A', name: 'Lisbon, 2 nights', lngLat: [-9.1, 38.7], destination: false, stay: true },
      { id: 'stay-B', name: 'Porto, 1 night', lngLat: [-8.6, 41.1], destination: false, stay: true },
    ])
  })

  it('names stay markers in German with nights plurals', () => {
    renderWithI18n(<span />, { language: 'de' })
    const stays = [
      { id: 'A', nights: 3, place: { id: 'p1', name: 'Porto', longitude: -8.6, latitude: 41.1, country_code: 'PT' } },
      { id: 'B', nights: 1, place: { id: 'p2', name: 'Porto', longitude: -8.6, latitude: 41.1, country_code: 'PT' } },
    ] as unknown as Stay[]
    expect(stayMarkers(stays).map((m) => m.name)).toEqual(['Porto, 3 Nächte', 'Porto, 1 Nacht'])
  })
})

describe('lodgingMarkers', () => {
  it('makes one lodging marker per lodging at its place, named after the place', () => {
    const lodgings = [
      { id: 'L1', place: { id: 'p1', name: 'Hotel Sol', longitude: -9.1, latitude: 38.7, country_code: 'PT' } },
      { id: 'L2', place: { id: 'p2', name: 'Campsite Mar', longitude: -8.9, latitude: 38.6, country_code: 'PT' } },
    ] as unknown as Lodging[]
    expect(lodgingMarkers(lodgings)).toEqual([
      { id: 'lodging-L1', name: 'Hotel Sol', lngLat: [-9.1, 38.7], destination: false, lodging: true },
      { id: 'lodging-L2', name: 'Campsite Mar', lngLat: [-8.9, 38.6], destination: false, lodging: true },
    ])
  })

  it('makes no markers for no lodgings', () => {
    expect(lodgingMarkers([])).toEqual([])
  })

  it('keeps lodging markers apart from stay markers of the same place', () => {
    const place = { id: 'p1', name: 'Lisbon', longitude: -9.1, latitude: 38.7, country_code: 'PT' }
    const stay = stayMarkers([{ id: 'A', nights: 2, place } as unknown as Stay])[0]
    const lodging = lodgingMarkers([{ id: 'A', place } as unknown as Lodging])[0]
    expect(mergeMarkers([stay], [lodging]).map((m) => m.id)).toEqual(['stay-A', 'lodging-A'])
  })
})
