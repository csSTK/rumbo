import { useQuery } from '@tanstack/react-query'
import { db } from '../../shared/offline/db'
import { useLive } from '../../shared/offline/useLive'
import type { Expense } from './api'
import { settingsQuery } from '../settings/api'
import { useTrip } from '../trips/hooks'
import { readExpenses } from './local'
import { readSettlements, type Settlement } from './settlements'

export function useExpenses(tripId: string, tripCurrency: string): Expense[] | undefined {
  return useLive(() => readExpenses(db, tripId, tripCurrency), [tripId, tripCurrency])
}

export function useSettlements(tripId: string, tripCurrency: string): Settlement[] | undefined {
  return useLive(() => readSettlements(db, tripId, tripCurrency), [tripId, tripCurrency])
}

/** The trip currency as the server derives it: the daily budget's, else the owner's home currency. */
export function useTripCurrency(tripId: string): string {
  const trip = useTrip(tripId)
  const home = useQuery(settingsQuery).data?.home_currency
  return trip.data?.daily_budget_currency ?? home ?? 'EUR'
}
