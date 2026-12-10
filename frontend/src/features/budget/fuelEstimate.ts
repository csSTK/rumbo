import { currencyExponent } from '../../shared/money'
import type { Trip } from '../trips/api'

/** The trip fields the estimate reads (the decimals arrive as strings from the server). */
export type FuelTrip = Pick<
  Trip,
  | 'travel_style'
  | 'vehicle_profile'
  | 'fuel_consumption_per_100'
  | 'fuel_price'
  | 'fuel_price_currency'
  | 'fuel_price_trip'
  | 'fuel_price_rate_date'
  | 'currency'
>

/** A stored route leg: stop to stop, or an origin leg (`origin_end` with one stop id). */
export interface FuelLeg {
  from_stop_id?: string | null
  to_stop_id?: string | null
  origin_end?: 'start' | 'end' | null
  distance_m?: number | null
  deleted_at?: string | null
}

export interface FuelDay {
  id: string
  stops: { id: string }[]
}

export interface FuelDayEstimate {
  distanceM: number
  quantity: number
  amountMinor: number
}

export interface FuelEstimate {
  unit: 'l' | 'kWh'
  perDay: Map<string, FuelDayEstimate>
  totalMinor: number
  currency: string
  rateDate: string | null
}

function positive(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : null
}

/** Round half up; the epsilon absorbs binary float noise such as 1298.4999999999998. */
function roundHalfUp(x: number): number {
  return Math.floor(x + 0.5 + 1e-9)
}

/**
 * Planned fuel or energy cost of the trip from its synced route legs (origin legs included), priced
 * with the server-converted `fuel_price_trip`, never a client rate. Rounded half up per day; the
 * total is the sum of the days. Null when the trip does not drive or the settings are incomplete.
 */
export function estimateFuel(trip: FuelTrip, legs: FuelLeg[], days: FuelDay[]): FuelEstimate | null {
  if (trip.travel_style !== 'road_trip' || !trip.vehicle_profile) return null
  const consumption = positive(trip.fuel_consumption_per_100)
  const price = positive(trip.fuel_price)
  const priceTrip = positive(trip.fuel_price_trip)
  if (consumption === null || price === null || priceTrip === null) return null

  const dayOfStop = new Map<string, string>()
  for (const d of days) for (const s of d.stops) dayOfStop.set(s.id, d.id)

  const distance = new Map<string, number>()
  for (const leg of legs) {
    if (leg.deleted_at || !leg.distance_m || leg.distance_m < 0) continue
    const stopId = leg.origin_end === 'start' ? leg.to_stop_id : leg.from_stop_id
    const dayId = stopId ? dayOfStop.get(stopId) : undefined
    if (!dayId) continue
    distance.set(dayId, (distance.get(dayId) ?? 0) + leg.distance_m)
  }

  const factor = 10 ** currencyExponent(trip.currency)
  const perDay = new Map<string, FuelDayEstimate>()
  let totalMinor = 0
  for (const d of days) {
    const distanceM = distance.get(d.id)
    if (!distanceM) continue
    const quantity = (distanceM * consumption) / 100_000
    const amountMinor = roundHalfUp(quantity * priceTrip * factor)
    perDay.set(d.id, { distanceM, quantity, amountMinor })
    totalMinor += amountMinor
  }

  return {
    unit: trip.vehicle_profile === 'ev' ? 'kWh' : 'l',
    perDay,
    totalMinor,
    currency: trip.currency,
    rateDate: trip.fuel_price_rate_date ?? null,
  }
}

/**
 * What the budget page shows for the fuel line: a real estimate, a hint why there is none yet, or
 * nothing. Nothing when the trip does not drive or consumption or price is missing (the user has
 * not asked for an estimate); `pending_price` while the server has not converted the price;
 * `no_routes` while no route leg has a distance.
 */
export type FuelState =
  | { kind: 'estimate'; estimate: FuelEstimate }
  | { kind: 'pending_price' }
  | { kind: 'no_routes' }

export function fuelState(trip: FuelTrip, legs: FuelLeg[], days: FuelDay[]): FuelState | null {
  if (trip.travel_style !== 'road_trip' || !trip.vehicle_profile) return null
  if (positive(trip.fuel_consumption_per_100) === null || positive(trip.fuel_price) === null) return null
  if (positive(trip.fuel_price_trip) === null) return { kind: 'pending_price' }
  const estimate = estimateFuel(trip, legs, days)
  if (!estimate || estimate.perDay.size === 0) return { kind: 'no_routes' }
  return { kind: 'estimate', estimate }
}
