import { db } from '../../shared/offline/db'
import { useLive } from '../../shared/offline/useLive'
import type { Expense } from './api'
import { readExpenses } from './local'

export function useExpenses(tripId: string, tripCurrency: string): Expense[] | undefined {
  return useLive(() => readExpenses(db, tripId, tripCurrency), [tripId, tripCurrency])
}
