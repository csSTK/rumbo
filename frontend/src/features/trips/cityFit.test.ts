import { describe, expect, it } from 'vitest'
import type { Bbox, Day, Lodging, PlaceBrief, Stay, Trip } from './api'
import { cityBox, cityFitBbox, openCityBbox } from './cityFit'

const box = (n: number): Bbox => [n, n, n + 0.2, n + 0.2]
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
    expect(cityFitBbox('city_trip', stays, null, place('dest', box(1)))).toEqual([10, 10, 20.2, 20.2])
  })

  it('uses a stay point where a stay has no box', () => {
    const point = { ...stay('s3', 2, undefined, []), place: { ...place('p-s3'), longitude: 30, latitude: 5 } }
    expect(cityFitBbox('city_trip', [...stays, point], null, null)).toEqual([10, 5, 30, 20.2])
  })

  it('uses the destination bbox when the trip has no stays', () => {
    expect(cityFitBbox('city_trip', [], null, place('dest', box(1)))).toEqual(box(1))
  })

  it('returns null when the selected day stay has no bbox', () => {
    expect(cityFitBbox('city_trip', [stay('s1', 0, undefined, ['d1'])], 'd1', place('dest', box(1)))).toBeNull()
    expect(cityFitBbox('city_trip', [], null, place('dest'))).toBeNull()
    expect(cityFitBbox('city_trip', [], null, null)).toBeNull()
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
    const s = withStops('s1', [{ id: 'd1', stops: [] }], [9.9, 49.9, 10.1, 50.1])
    expect(openCityBbox('s1', null, [s], [])).toEqual([9.9, 49.9, 10.1, 50.1])
  })

  it('is none when no city is open, a day is open or the city is gone', () => {
    const s = withStops('s1', [{ id: 'd1', stops: [[11, 51]] }])
    expect(openCityBbox(null, null, [s], [])).toBeNull()
    expect(openCityBbox('s1', 'd1', [s], [])).toBeNull()
    expect(openCityBbox('gone', null, [s], [])).toBeNull()
  })
})

describe('oversized admin-area boxes', () => {
  const hamburg: Bbox = [8.10449905693531, 53.39511185654728, 10.325280278921127, 54.02765001948981]
  const hamburgPlace = { ...place('hh', hamburg), longitude: 10.0013, latitude: 53.5502 }

  it('frames a city-sized area around the centre for the recorded Hamburg box', () => {
    const fit = cityFitBbox('city_trip', [], null, hamburgPlace)!
    expect(fit[0]).toBeLessThan(10.0013)
    expect(fit[2]).toBeGreaterThan(10.0013)
    expect((fit[3] - fit[1]) * 111.32).toBeCloseTo(40, 0)
    expect(fit[2] - fit[0]).toBeLessThan(1)
  })

  it('applies to the selected stay and the stay union', () => {
    const s = { ...stay('s1', 0, hamburg, ['d1']), place: hamburgPlace } as Stay
    const sel = cityFitBbox('city_trip', [s], 'd1', null)!
    expect(sel[3] - sel[1]).toBeLessThan(0.5)
    expect(cityFitBbox('city_trip', [s], null, null)).toEqual(sel)
  })

  it('keeps a normal city box and returns null without a box', () => {
    const normal: Bbox = [9.9, 53.45, 10.1, 53.65]
    expect(cityBox(normal, 10, 53.55)).toEqual(normal)
    expect(cityBox(null, 10, 53.55)).toBeNull()
    expect(cityBox(undefined, 10, 53.55)).toBeNull()
  })
})
