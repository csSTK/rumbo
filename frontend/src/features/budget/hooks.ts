import { useQuery } from '@tanstack/react-query'
import { db } from '../../shared/offline/db'
import { useLive } from '../../shared/offline/useLive'
import type { Expense } from './api'
import { meQuery } from '../auth/api'
import { useTrip } from '../trips/hooks'
import { readExpenses } from './local'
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
