import { describe, expect, it } from 'vitest'
import type { Bbox, Day, Lodging, PlaceBrief, Stay, Trip } from './api'
import { cityFitBbox, openCityBbox } from './cityFit'

const box = (n: number): Bbox => [n, n, n + 1, n + 1]
const place = (id: string, bbox?: Bbox): PlaceBrief => ({
  id,
  name: id,
  longitude: 0,
  latitude: 0,
  country_code: 'DE',
  timezone: null,
  ...(bbox ? { bbox } : {}),
})
const day = (id: string) => ({ id }) as Day
const stay = (id: string, position: number, bbox: Bbox | undefined, days: string[]): Stay =>
  ({ id, position, place: place(`p-${id}`, bbox), days: days.map(day) }) as Stay

const stays = [stay('s2', 1, box(20), ['d3']), stay('s1', 0, box(10), ['d1', 'd2'])]

describe('cityFitBbox', () => {
  it('uses the selected day stay for a multi-city trip', () => {
    expect(cityFitBbox('city_trip', stays, 'd3', place('dest', box(1)))).toEqual(box(20))
  })

  it('fits the union of all stay boxes when no day is selected', () => {
    expect(cityFitBbox('city_trip', stays, null, place('dest', box(1)))).toEqual([10, 10, 21, 21])
  })

  it('uses a stay point where a stay has no box', () => {
    const point = { ...stay('s3', 2, undefined, []), place: { ...place('p-s3'), longitude: 30, latitude: 5 } }
    expect(cityFitBbox('city_trip', [...stays, point], null, null)).toEqual([10, 5, 30, 21])
  })

  it('uses the destination bbox when the trip has no stays', () => {
    expect(cityFitBbox('city_trip', [], null, place('dest', box(1)))).toEqual(box(1))
  })

  it('returns null when the selected day stay has no bbox', () => {
    expect(cityFitBbox('city_trip', [stay('s1', 0, undefined, ['d1'])], 'd1', place('dest', box(1)))).toBeNull()
    expect(cityFitBbox('city_trip', [], null, place('dest'))).toBeNull()
    expect(cityFitBbox('city_trip', [], null, null)).toBeNull()
  })

  it('ignores a crossing stay box and uses that stay point in the union', () => {
    const crossing: Bbox = [170, 10, -170, 12]
    const point = { ...stay('s3', 2, crossing, ['d4']), place: { ...place('p-s3', crossing), longitude: 175, latitude: 11 } }
    expect(cityFitBbox('city_trip', [stays[1], point], null, null)).toEqual([10, 10, 175, 11])
  })

  it('returns null for a crossing selected stay box', () => {
    expect(cityFitBbox('city_trip', [stay('s1', 0, [170, 10, -170, 12], ['d1'])], 'd1', place('dest', box(1)))).toBeNull()
  })

  it('returns null for a crossing destination box while the trip has no stays', () => {
    expect(cityFitBbox('city_trip', [], null, place('dest', [170, 10, -170, 12]))).toBeNull()
  })

  it('returns null for other travel styles', () => {
    expect(cityFitBbox('road_trip' as Trip['travel_style'], stays, null, place('dest', box(1)))).toBeNull()
  })
})

describe('openCityBbox', () => {
  const at = (lng: number, lat: number) => ({ ...place('x'), longitude: lng, latitude: lat })
  const withStops = (id: string, days: { id: string; stops: [number, number][] }[], bbox?: Bbox) =>
    ({
      id,
      position: 0,
      place: { ...at(10, 50), ...(bbox ? { bbox } : {}) },
      days: days.map((d) => ({ id: d.id, stops: d.stops.map(([lng, lat]) => ({ place: at(lng, lat) })) })),
    }) as unknown as Stay
  const lodging = (stayId: string, lng: number, lat: number) =>
    ({ id: `l-${stayId}`, place: at(lng, lat), days: [{ id: 'dx', stay_id: stayId }] }) as unknown as Lodging

  it('frames the stay place, its stops and its lodgings', () => {
    const s = withStops('s1', [{ id: 'd1', stops: [[11, 51]] }, { id: 'd2', stops: [[9, 49.5]] }])
    expect(openCityBbox('s1', null, [s], [lodging('s1', 12, 50)])).toEqual([9, 49.5, 12, 51])
  })

  it('leaves out the lodgings and stops of other cities', () => {
    const s1 = withStops('s1', [{ id: 'd1', stops: [] }])
    const s2 = withStops('s2', [{ id: 'd2', stops: [[40, 40]] }])
    expect(openCityBbox('s1', null, [s1, s2], [lodging('s2', 41, 41)])).toEqual([10, 50, 10, 50])
  })

  it('uses the stay box when the city has nothing but its place', () => {
    const s = withStops('s1', [{ id: 'd1', stops: [] }], [9.5, 49.5, 10.5, 50.5])
    expect(openCityBbox('s1', null, [s], [])).toEqual([9.5, 49.5, 10.5, 50.5])
  })

  it('ignores a crossing stay box and frames the stay point instead', () => {
    const s = withStops('s1', [{ id: 'd1', stops: [] }], [170, 49, -170, 51])
    expect(openCityBbox('s1', null, [s], [])).toEqual([10, 50, 10, 50])
  })

  it('is none when no city is open, a day is open or the city is gone', () => {
    const s = withStops('s1', [{ id: 'd1', stops: [[11, 51]] }])
    expect(openCityBbox(null, null, [s], [])).toBeNull()
    expect(openCityBbox('s1', 'd1', [s], [])).toBeNull()
    expect(openCityBbox('gone', null, [s], [])).toBeNull()
  })
})
