import { useQuery } from '@tanstack/react-query'
import { db } from '../../shared/offline/db'
import { useLive } from '../../shared/offline/useLive'
import type { Expense } from './api'
import { meQuery } from '../auth/api'
import type { Trip } from '../trips/api'
import { useTrip } from '../trips/hooks'
import { participantsOf } from '../trips/day/DayParticipants'
import type { Member } from '../trips/members/api'
import { membersKey, useMeId } from '../trips/members/storedMembers'
import { dayIdForDate } from './summary'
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
  return useCurrencyOf(useTrip(tripId).data)
}

/**
 * `useTripCurrency` for a caller that reads the trip itself: a second read of the same trip answers in its
 * own time, and until then the amounts would show in the fallback currency.
 */
export function useCurrencyOf(trip: Trip | undefined): string {
  const home = useQuery(meQuery).data?.home_currency
  return trip?.currency || trip?.daily_budget_currency || home || 'EUR'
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

/**
 * How many people the daily budget covers on a date: the trip members minus those marked absent on that trip day
 * (the day-participation rule of the day view). The budget is per person, so groups compare spend with budget x this.
 * null while anything is still loading (show only the spend then). Without a stored member list it is 1; for a date that is no trip day, the member count.
 */
export function useBudgetPeople(tripId: string): (date: string) => number | null {
  // null = confirmed not stored (undefined = still reading), so loading never looks like a one-person trip.
  const members = useLive(async () => (await db.getMeta<Member[]>(membersKey(tripId))) ?? null, [tripId])
  const absences = useLive(async () => (await db.day_absences.where('trip_id').equals(tripId).toArray()).filter((r) => !r.deleted_at).map((r) => ({ id: r.id as string, day_id: r.day_id as string, user_id: r.user_id as string })), [tripId])
  // Only ids and positions: the full day read (stops, places) is far heavier than this needs.
  const days = useLive(async () => (await db.days.where('trip_id').equals(tripId).toArray()).filter((d) => !d.deleted_at).map((d) => ({ id: d.id as string, position: d.position as number })), [tripId])
  const trip = useTrip(tripId)
  const tripStart = trip.data?.start_date ?? null
  const meId = useMeId()
  return (date) => {
    if (members === undefined || days === undefined || absences === undefined || !trip.data) return null
    if (!members || members.length === 0) return 1
    const dayId = dayIdForDate(date, days, tripStart)
    if (!dayId) return members.length
    return participantsOf(members, absences, dayId, meId).filter((p) => p.joining).length
  }
}
