import { describe, expect, it } from 'vitest'
import { dayCountry, stayCountry, tripCountries } from './tripCountries'

const places = [
  { id: 'lis', country_code: 'PT' },
  { id: 'mad', country_code: 'ES' },
  { id: 'porto', country_code: 'pt' },
  { id: 'unk', country_code: 'ZZ' },
  { id: 'blank', country_code: '' },
  { id: 'none', country_code: null },
]

describe('dayCountry', () => {
  const stays = [{ id: 's1', place_id: 'lis', position: 0 }]

  it('uses the stay place country', () => {
    expect(dayCountry({ id: 'd1', stay_id: 's1' }, stays, [{ day_id: 'd1', place_id: 'mad', position: 0 }], places)).toBe('PT')
  })

  it('falls back to the last stop of a day without a stay', () => {
    const stops = [
      { day_id: 'd2', place_id: 'lis', position: 0 },
      { day_id: 'd2', place_id: 'mad', position: 1 },
    ]
    expect(dayCountry({ id: 'd2', stay_id: null }, stays, stops, places)).toBe('ES')
  })

  it('falls back to the stops when the stay place has no usable country', () => {
    const odd = [{ id: 's9', place_id: 'unk' }]
    expect(dayCountry({ id: 'd3', stay_id: 's9' }, odd, [{ day_id: 'd3', place_id: 'mad', position: 0 }], places)).toBe('ES')
  })

  it('skips ZZ, empty and missing codes and returns null when nothing is known', () => {
    const stops = [
      { day_id: 'd4', place_id: 'unk', position: 0 },
      { day_id: 'd4', place_id: 'blank', position: 1 },
      { day_id: 'd4', place_id: 'ghost', position: 2 },
    ]
    expect(dayCountry({ id: 'd4' }, [], stops, places)).toBeNull()
  })

  it('accepts a place map and ignores the stops of other days', () => {
    const map = new Map(places.map((p) => [p.id, p]))
    expect(dayCountry({ id: 'd5' }, [], [{ day_id: 'other', place_id: 'mad', position: 0 }], map)).toBeNull()
  })
})

describe('tripCountries', () => {
  it('lists the stay countries in stay order without duplicates', () => {
    const stays = [
      { id: 's2', place_id: 'mad', position: 1 },
      { id: 's1', place_id: 'lis', position: 0 },
      { id: 's3', place_id: 'porto', position: 2 },
      { id: 's4', place_id: 'unk', position: 3 },
    ]
    expect(tripCountries([], stays, [], places)).toEqual(['PT', 'ES'])
  })

  it('uses the stops in day order when no stay has a country, a stay-less day falling back to its last stop', () => {
    const days = [
      { id: 'd2', position: 1 },
      { id: 'd1', position: 0 },
      { id: 'd3', position: 2 },
    ]
    const stops = [
      { day_id: 'd1', place_id: 'lis', position: 0 },
      { day_id: 'd2', place_id: 'lis', position: 0 },
      { day_id: 'd2', place_id: 'mad', position: 1 },
      { day_id: 'd3', place_id: 'none', position: 0 },
    ]
    expect(tripCountries(days, [], stops, places)).toEqual(['PT', 'ES'])
  })

  it('includes a stay-less day abroad and a day whose stay place is ZZ', () => {
    const stays = [
      { id: 's1', place_id: 'lis', position: 0 },
      { id: 's2', place_id: 'unk', position: 1 },
    ]
    const days = [
      { id: 'd1', position: 0, stay_id: 's1' },
      { id: 'd2', position: 1, stay_id: null },
      { id: 'd3', position: 2, stay_id: 's2' },
    ]
    const stops = [
      { day_id: 'd2', place_id: 'mad', position: 0 },
      { day_id: 'd3', place_id: 'mad', position: 0 },
    ]
    expect(tripCountries(days, stays, stops, places)).toEqual(['PT', 'ES'])
  })

  it('adds the country of a stay that has no days yet after the day countries', () => {
    const stays = [
      { id: 's1', place_id: 'lis', position: 0 },
      { id: 's2', place_id: 'mad', position: 1 },
    ]
    expect(tripCountries([{ id: 'd1', position: 0, stay_id: 's1' }], stays, [], places)).toEqual(['PT', 'ES'])
  })

  it('returns an empty list for an empty trip', () => {
    expect(tripCountries([], [], [], places)).toEqual([])
  })
})

describe('stayCountry', () => {
  it('normalises and skips ZZ, empty, missing and malformed codes', () => {
    expect(stayCountry({ country_code: ' pt ' })).toBe('PT')
    expect(stayCountry({ country_code: 'ZZ' })).toBeNull()
    expect(stayCountry({ country_code: '' })).toBeNull()
    expect(stayCountry(null)).toBeNull()
  })
})
