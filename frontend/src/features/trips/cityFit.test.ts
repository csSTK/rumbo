import { describe, expect, it } from 'vitest'
import type { Bbox, Day, PlaceBrief, Stay, Trip } from './api'
import { cityFitBbox } from './cityFit'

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

  it('uses the first stay by position when no day is selected', () => {
    expect(cityFitBbox('city_trip', stays, null, place('dest', box(1)))).toEqual(box(10))
  })

  it('uses the destination bbox when the trip has no stays', () => {
    expect(cityFitBbox('city_trip', [], null, place('dest', box(1)))).toEqual(box(1))
  })

  it('returns null when the chosen place has no bbox', () => {
    expect(cityFitBbox('city_trip', [stay('s1', 0, undefined, ['d1'])], null, place('dest', box(1)))).toBeNull()
    expect(cityFitBbox('city_trip', [], null, place('dest'))).toBeNull()
    expect(cityFitBbox('city_trip', [], null, null)).toBeNull()
  })

  it('returns null for other travel styles', () => {
    expect(cityFitBbox('road_trip' as Trip['travel_style'], stays, null, place('dest', box(1)))).toBeNull()
  })
})
