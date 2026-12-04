import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Day, PlaceBrief, Stay, Trip } from '../api'
import { daySun } from './daySun'

const place = (id: string, lat: number, lon: number, timezone: string | null): PlaceBrief => ({
  id,
  name: id,
  latitude: lat,
  longitude: lon,
  country_code: 'XX',
  timezone,
})

const munich = place('munich', 48.137, 11.575, 'Europe/Berlin')
const lisbon = place('lisbon', 38.72, -9.14, 'Europe/Lisbon')
const tokyo = place('tokyo', 35.68, 139.69, 'Asia/Tokyo')

const day = (over: Partial<Day> = {}): Day =>
  ({ id: 'd1', trip_id: 't', position: 2, stay_id: null, stops: [], ...over }) as Day
const stop = (p: PlaceBrief) => ({ id: `s-${p.id}`, place_id: p.id, place: p }) as Day['stops'][number]
const stay = (p: PlaceBrief): Stay => ({ id: 'st1', place_id: p.id, place: p }) as Stay
const trip = (over: Partial<Trip> = {}): Trip =>
  ({ start_date: '2026-06-20', destination: tokyo, ...over }) as Trip

describe('daySun', () => {
  it('uses the stay place for a day in a stay, even with stops elsewhere', () => {
    const r = daySun(trip(), day({ stay_id: 'st1', stops: [stop(lisbon)] }), [stay(munich)])
    expect(r?.place.id).toBe('munich')
    expect(r?.zone).toBe('Europe/Berlin')
    expect(r?.date).toBe('2026-06-22')
    expect(r?.sun.sunrise).not.toBeNull()
  })

  it('uses the last stop for a day without a stay', () => {
    const r = daySun(trip(), day({ stops: [stop(munich), stop(lisbon)] }), [])
    expect(r?.place.id).toBe('lisbon')
    expect(r?.zone).toBe('Europe/Lisbon')
  })

  it('uses the trip destination for an empty day without a stay', () => {
    const r = daySun(trip(), day(), [])
    expect(r?.place.id).toBe('tokyo')
    expect(r?.zone).toBe('Asia/Tokyo')
  })

  it('gives different times for each anchor', () => {
    const a = daySun(trip(), day({ stay_id: 'st1' }), [stay(munich)])!.sun.sunrise
    const b = daySun(trip(), day({ stops: [stop(lisbon)] }), [])!.sun.sunrise
    const c = daySun(trip(), day(), [])!.sun.sunrise
    expect(new Set([a, b, c]).size).toBe(3)
  })

  it('returns null without a trip start date', () => {
    expect(daySun(trip({ start_date: null }), day({ stops: [stop(munich)] }), [])).toBeNull()
  })

  it('returns null when there is no place at all', () => {
    expect(daySun(trip({ destination: null }), day(), [])).toBeNull()
  })

  it('falls back to the device zone (undefined) for a place without timezone', () => {
    const r = daySun(trip(), day({ stops: [stop(place('x', 10, 10, null))] }), [])
    expect(r?.zone).toBeUndefined()
    expect(r?.sun.sunrise).not.toBeNull()
  })

  it('passes polar day and night from the shared fixture through', () => {
    const cases = (
      JSON.parse(
        readFileSync(resolve(process.cwd(), '../backend/tests/planner/sun_reference.json'), 'utf8'),
      ) as { cases: { lat: number; lon: number; date: string; zone: string; polar: 'day' | 'night' | null }[] }
    ).cases.filter((c) => c.polar)
    expect(cases.some((c) => c.polar === 'day')).toBe(true)
    expect(cases.some((c) => c.polar === 'night')).toBe(true)
    for (const c of cases) {
      const p = place('p', c.lat, c.lon, c.zone)
      const r = daySun(trip({ start_date: c.date }), day({ position: 0, stops: [stop(p)] }), [])
      expect(r?.sun.polar).toBe(c.polar)
      expect(r?.sun.sunrise).toBeNull()
    }
  })
})
