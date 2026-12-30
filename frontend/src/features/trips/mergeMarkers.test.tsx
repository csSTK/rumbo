import { describe, expect, it, vi } from 'vitest'
import type { MapMarker } from '../map/TripMap'
import type { Lodging, Stay } from './api'
import { renderWithI18n } from '../../test/renderWithI18n'
import { lodgingMarkers, mergeMarkers, stayMarkers } from './mergeMarkers'
import { wishlistMarkers } from '../wishlist/wishlistMarkers'
import type { WishlistItem } from '../wishlist/api'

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

  it('keeps the place-search marker when a charger result has the same id (search lists come first)', () => {
    const onSelect = vi.fn()
    const placeSearch = marker('poi-ionity', 'Ionity Sintra', { poi: true, onSelect })
    const charger = marker('poi-ionity', 'Ionity Sintra', { poi: true })
    const merged = mergeMarkers([placeSearch], [charger])
    expect(merged).toEqual([placeSearch])
    expect(merged[0].onSelect).toBe(onSelect)
  })

  it('drops a POI, charger or poll dot whose place a stop marker already shows', () => {
    const stop = marker('s1', 'Cafe', { placeId: 'p1' })
    const merged = mergeMarkers(
      [stop],
      [marker('p1', 'Cafe', { poi: true, placeId: 'p1' }), marker('p2', 'Other', { poi: true, placeId: 'p2' })],
      [marker('poll-o1', 'Cafe', { poi: true, placeId: 'p1' })],
      [marker('c1', 'Charger', { poi: true, placeId: 'p1' })],
    )
    expect(merged.map((m) => m.id)).toEqual(['s1', 'p2'])
  })

  it('keeps a POI dot when no stop shows its place', () => {
    const merged = mergeMarkers([marker('s1', 'A')], [marker('p1', 'A', { poi: true, placeId: 'p1' })])
    expect(merged.map((m) => m.id)).toEqual(['s1', 'p1'])
  })

  it('keeps the first marker for a repeated id, including within one list', () => {
    const merged = mergeMarkers([marker('p1', 'First', { poi: true }), marker('p1', 'Second', { poi: true })], [marker('p1', 'Third')])
    expect(merged).toEqual([marker('p1', 'First', { poi: true })])
  })

  it('returns an empty list for no markers', () => {
    expect(mergeMarkers([], [])).toEqual([])
  })
})

describe('stayMarkers select', () => {
  const stays = [
    { id: 'A', nights: 2, place: { name: 'Lisbon', longitude: -9.1, latitude: 38.7 } },
    { id: 'B', nights: 1, place: { name: 'Porto', longitude: -8.6, latitude: 41.1 } },
  ] as unknown as Stay[]

  it('makes each stay marker selectable with its stay id', () => {
    const onSelect = vi.fn()
    const markers = stayMarkers(stays, null, onSelect)
    markers[1].onSelect?.()
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('B')
  })

  it('leaves the markers display-only without a handler', () => {
    expect(stayMarkers(stays).every((m) => m.onSelect === undefined)).toBe(true)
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

  it('names stay markers in German with nights plurals', async () => {
    await renderWithI18n(<span />, { language: 'de' })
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

const wish = (id: string, lng: number, lat: number): WishlistItem => ({
  id, trip_id: 't', place_id: `p-${id}`, note: null, category: null, added_by_user_id: null, position: 0, version: 1,
  place: { id: `p-${id}`, name: `Place ${id}`, longitude: lng, latitude: lat, country_code: 'PT', timezone: null },
})

describe('wishlistMarkers', () => {
  it('makes one wish marker per item with a wish- id, skipping items without a place', () => {
    const onSelect = vi.fn()
    const markers = wishlistMarkers([wish('a', -9.1, 38.7), { ...wish('b', 0, 0), place: null }], onSelect)
    expect(markers).toHaveLength(1)
    expect(markers[0]).toMatchObject({ id: 'wish-a', name: 'Place a', lngLat: [-9.1, 38.7], wish: true, destination: false })
    markers[0].onSelect?.()
    expect(onSelect).toHaveBeenCalledWith('a')
  })

  it('lets an itinerary marker win at the same place', () => {
    const stop = marker('s1', 'Place a', { lngLat: [-9.1, 38.7] })
    const merged = mergeMarkers(wishlistMarkers([wish('a', -9.1, 38.7), wish('b', -8, 39)]), [stop])
    expect(merged.map((m) => m.id)).toEqual(['wish-b', 's1'])
  })

  it('keeps a wishlist pin next to a poi marker elsewhere and drops a repeated wish id', () => {
    const pins = wishlistMarkers([wish('a', -9.1, 38.7)])
    const merged = mergeMarkers(pins, [marker('poi-1', 'X', { poi: true })], pins)
    expect(merged.map((m) => m.id)).toEqual(['wish-a', 'poi-1'])
  })
})
