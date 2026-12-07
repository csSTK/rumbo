import { useQuery } from '@tanstack/react-query'
import { db } from '../../shared/offline/db'
import { useLive } from '../../shared/offline/useLive'
import type { Expense } from './api'
import { meQuery } from '../auth/api'
import { useTrip } from '../trips/hooks'
import { readExpenses } from './local'
import { fuelState, type FuelLeg, type FuelState } from './fuelEstimate'
import { readDays, readTrip } from '../trips/local'
import { readSettlements, type Settlement } from './settlements'

export function useExpenses(tripId: string, tripCurrency: string): Expense[] | undefined {
  return useLive(() => readExpenses(db, tripId, tripCurrency), [tripId, tripCurrency])
}

export function useSettlements(tripId: string, tripCurrency: string): Settlement[] | undefined {
  return useLive(() => readSettlements(db, tripId, tripCurrency), [tripId, tripCurrency])
}

/**
 * The trip's own (synced) currency. A row without it (pulled before the column existed) falls back
 * to what the server backfills: the daily budget currency, else the home currency, else EUR.
 */
export function useTripCurrency(tripId: string): string {
  const trip = useTrip(tripId)
  const home = useQuery(meQuery).data?.home_currency
  return trip.data?.currency || trip.data?.daily_budget_currency || home || 'EUR'
}

/**
 * What to show for the planned fuel or energy cost, from the local store (works offline).
 * `undefined` while loading, `null` for nothing, else an estimate or the reason there is none yet.
 */
export function useFuelEstimate(tripId: string): FuelState | null | undefined {
  return useLive(async () => {
    const { trip } = await readTrip(db, tripId)
    if (!trip) return null
    const [days, legs] = await Promise.all([
      readDays(db, tripId),
      db.route_legs.where('trip_id').equals(tripId).toArray(),
    ])
    return fuelState(trip, legs as unknown as FuelLeg[], days)
  }, [tripId])
}
