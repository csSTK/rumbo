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

/** `undefined` while the trip's currency is not known yet (the amounts would be converted to a guess). */
export function useExpenses(tripId: string, tripCurrency: string | undefined): Expense[] | undefined {
  const rows = useLive(async () => (tripCurrency ? readExpenses(db, tripId, tripCurrency) : undefined), [tripId, tripCurrency])
  return tripCurrency ? rows : undefined
}

export function useSettlements(tripId: string, tripCurrency: string | undefined): Settlement[] | undefined {
  const rows = useLive(async () => (tripCurrency ? readSettlements(db, tripId, tripCurrency) : undefined), [tripId, tripCurrency])
  return tripCurrency ? rows : undefined
}

/**
 * The trip currency for a caller that reads the trip itself: a second read of the same trip answers in its
 * own time, and until then the amounts would show in the fallback currency.
 */
export function useCurrencyOf(trip: Trip | undefined): string {
  return useKnownCurrencyOf(trip) ?? 'EUR'
}

/**
 * Like `useCurrencyOf`, but `undefined` until the currency is really known: no trip yet, or a trip row without any
 * currency while /auth/me (the home currency) has not answered. Screens show no amount and offer no currency until then.
 */
export function useKnownCurrencyOf(trip: Trip | undefined): string | undefined {
  const me = useQuery(meQuery)
  if (!trip) return undefined
  const own = trip.currency || trip.daily_budget_currency
  if (own) return own
  if (me.isPending) return undefined
  return me.data?.home_currency || 'EUR'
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
