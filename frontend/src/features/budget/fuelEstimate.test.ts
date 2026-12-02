import { describe, expect, it } from 'vitest'
import { estimateFuel, fuelState, type FuelDay, type FuelLeg, type FuelTrip } from './fuelEstimate'

const trip = (over: Partial<FuelTrip> = {}): FuelTrip => ({
  travel_style: 'road_trip',
  vehicle_profile: 'car',
  fuel_consumption_per_100: '7.00',
  fuel_price: '1.7890',
  fuel_price_currency: 'EUR',
  fuel_price_trip: '1.7890',
  fuel_price_rate_date: '2026-12-01',
  currency: 'EUR',
  ...over,
})

const days: FuelDay[] = [
  { id: 'd1', stops: [{ id: 's1' }, { id: 's2' }] },
  { id: 'd2', stops: [{ id: 's3' }, { id: 's4' }] },
  { id: 'd3', stops: [{ id: 's5' }] },
]

const legs: FuelLeg[] = [
  { from_stop_id: 's1', to_stop_id: 's2', distance_m: 100_000 },
  { from_stop_id: 's3', to_stop_id: 's4', distance_m: 150_000 },
]

describe('estimateFuel', () => {
  it('car: 100 km and 150 km at 7 l/100 and 1.789 per l, the days sum to the total', () => {
    const e = estimateFuel(trip(), legs, days)!
    expect(e.unit).toBe('l')
    expect(e.currency).toBe('EUR')
    expect(e.rateDate).toBe('2026-12-01')
    expect(e.perDay.get('d1')).toEqual({ distanceM: 100_000, quantity: 7, amountMinor: 1252 })
    expect(e.perDay.get('d2')).toEqual({ distanceM: 150_000, quantity: 10.5, amountMinor: 1878 })
    expect(e.totalMinor).toBe(3130)
    expect([...e.perDay.values()].reduce((s, d) => s + d.amountMinor, 0)).toBe(e.totalMinor)
  })

  it('ev: counts kWh with the same formula', () => {
    const e = estimateFuel(trip({ vehicle_profile: 'ev', fuel_consumption_per_100: '18', fuel_price_trip: '0.30' }), legs, days)!
    expect(e.unit).toBe('kWh')
    expect(e.perDay.get('d1')).toEqual({ distanceM: 100_000, quantity: 18, amountMinor: 540 })
    expect(e.totalMinor).toBe(540 + 810)
  })

  it('counts origin start legs on the to-stop day and end legs on the from-stop day', () => {
    const origin: FuelLeg[] = [
      { from_stop_id: null, to_stop_id: 's1', origin_end: 'start', distance_m: 50_000 },
      { from_stop_id: 's5', to_stop_id: null, origin_end: 'end', distance_m: 200_000 },
    ]
    const base = estimateFuel(trip(), legs, days)!
    const e = estimateFuel(trip(), [...legs, ...origin], days)!
    expect(e.totalMinor).toBeGreaterThan(base.totalMinor)
    expect(e.perDay.get('d1')!.distanceM).toBe(150_000)
    expect(e.perDay.get('d2')!.distanceM).toBe(150_000)
    expect(e.perDay.get('d3')).toEqual({ distanceM: 200_000, quantity: 14, amountMinor: 2505 })
    expect(e.totalMinor).toBe(1878 + 1878 + 2505)
  })

  it('ignores deleted legs and legs whose stops are gone', () => {
    const e = estimateFuel(
      trip(),
      [...legs, { from_stop_id: 's1', to_stop_id: 's2', distance_m: 900_000, deleted_at: '2026-12-01T00:00:00Z' }, { from_stop_id: 'gone', to_stop_id: 'gone2', distance_m: 5000 }],
      days,
    )!
    expect(e.perDay.get('d1')!.distanceM).toBe(100_000)
    expect(e.totalMinor).toBe(3130)
  })

  it('has no entry for a day without legs', () => {
    expect(estimateFuel(trip(), legs, days)!.perDay.has('d3')).toBe(false)
  })

  it('returns null without consumption', () => {
    expect(estimateFuel(trip({ fuel_consumption_per_100: null }), legs, days)).toBeNull()
  })

  it('returns null without a price', () => {
    expect(estimateFuel(trip({ fuel_price: null }), legs, days)).toBeNull()
  })

  it('returns null while fuel_price_trip is not converted', () => {
    expect(estimateFuel(trip({ fuel_price_trip: null }), legs, days)).toBeNull()
  })

  it('returns null for a city trip', () => {
    expect(estimateFuel(trip({ travel_style: 'city_trip' }), legs, days)).toBeNull()
  })

  it('returns null without a vehicle profile', () => {
    expect(estimateFuel(trip({ vehicle_profile: null }), legs, days)).toBeNull()
  })

  it('uses the stored trip-currency price for a foreign price and returns the trip currency', () => {
    const e = estimateFuel(trip({ fuel_price: '2.00', fuel_price_currency: 'USD', fuel_price_trip: '1.80' }), legs, days)!
    expect(e.currency).toBe('EUR')
    expect(e.perDay.get('d1')!.amountMinor).toBe(1260)
  })

  it('rounds a zero-decimal currency (JPY) half up per day', () => {
    // 100 km at 7 l/100 = 7 l at 185.5 JPY = 1298.5 -> 1299
    const e = estimateFuel(trip({ currency: 'JPY', fuel_price: '185.5', fuel_price_currency: 'JPY', fuel_price_trip: '185.5' }), legs.slice(0, 1), days)!
    expect(e.perDay.get('d1')!.amountMinor).toBe(1299)
    expect(e.totalMinor).toBe(1299)
  })
})

describe('fuelState', () => {
  it('is an estimate with legs and settings', () => {
    expect(fuelState(trip(), legs, days)?.kind).toBe('estimate')
  })
  it('waits for the price conversion', () => {
    expect(fuelState(trip({ fuel_price_trip: null }), legs, days)).toEqual({ kind: 'pending_price' })
  })
  it('waits for routes instead of a zero total', () => {
    expect(fuelState(trip(), [], days)).toEqual({ kind: 'no_routes' })
  })
  it('is nothing without consumption or price, or for city trips', () => {
    expect(fuelState(trip({ fuel_consumption_per_100: null, fuel_price_trip: null }), [], days)).toBeNull()
    expect(fuelState(trip({ fuel_price: null, fuel_price_trip: null }), [], days)).toBeNull()
    expect(fuelState(trip({ travel_style: 'city_trip' }), legs, days)).toBeNull()
  })
})
