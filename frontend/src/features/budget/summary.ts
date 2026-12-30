import { i18n } from '../../shared/i18n'
import { formatPrice } from '../bookings/api'
import type { Booking } from '../bookings/api'
import { calendarDate, knownZone } from '../../shared/dates/calendar'
import { weekdayDate } from '../bookings/dates'
import type { TodayPick } from '../trips/today/pickToday'
import type { BudgetRate, Expense } from './api'
import { currencyExponent } from '../../shared/money'

export interface ExpenseGroup {
  key: string
  label: string
  /** Whether the date falls on one of the trip's days (only those have a daily budget). */
  tripDay: boolean
  expenses: Expense[]
  /** Nights of other days' accommodation expenses that count on this date (listed after the cards). */
  carried: Charge[]
  /** Sum of the known trip-currency amounts. */
  spentMinor: number
  /** Expenses left out of `spentMinor` because the server has not converted them yet. */
  unconverted: number
}

const pad = (n: number) => String(n).padStart(2, '0')

export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number)
  const next = new Date(y, m - 1, d + days)
  return `${next.getFullYear()}-${pad(next.getMonth() + 1)}-${pad(next.getDate())}`
}

function dateLabel(date: string): string {
  const [y, m, d] = date.split('-').map(Number)
  return weekdayDate(new Date(y, m - 1, d))
}

/** "Day N · date" for the trip day at `position`, or "Day N" when the trip has no start date. */
export function tripDayLabel(position: number, tripStart: string | null): string {
  const n = position + 1
  return tripStart
    ? i18n.t('budget:dayLabel', { n, date: dateLabel(addDays(tripStart, position)) })
    : i18n.t('budget:dayNumber', { n })
}

/** Local calendar date (YYYY-MM-DD) of today. */
export function today(): string {
  const d = new Date()
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** The date a new expense starts on: today in the trip's zone (as the Today view picks it), else the device's today. */
export function expenseDefaultDate(pick: TodayPick | null): string {
  return pick?.status === 'today' ? pick.date : today()
}

/** The id of the trip day that falls on `date` (start date + position), or null. */
export function dayIdForDate(date: string, days: { id: string; position: number }[], tripStart: string | null): string | null {
  if (!tripStart) return null
  return days.find((d) => addDays(tripStart, d.position) === date)?.id ?? null
}

/** One date's part of an expense: the whole amount, or one night of a spread accommodation expense. */
export interface Charge {
  expense: Expense
  date: string
  /** Trip-currency minor units; null while the server has not converted the expense. */
  minor: number | null
  /** 1-based night and night count of a spread expense; null for an unspread one. */
  night: { n: number; of: number } | null
}

type SpreadBooking = Pick<Booking, 'id' | 'type' | 'starts_at' | 'ends_at' | 'timezone'>

/** `amount` split into `parts` whole minor units; the remainder goes on the first one, so the parts add up exactly. */
export function splitMinor(amount: number, parts: number): number[] {
  const base = Math.trunc(amount / parts)
  return Array.from({ length: parts }, (_, i) => (i === 0 ? amount - base * (parts - 1) : base))
}

/**
 * The nights (dates) of an accommodation or campsite booking: from its local start date up to, not
 * including, its local end date, in the booking's zone (the device's zone when unknown). Fewer than two
 * nights, or a missing start/end, return an empty list (nothing to spread).
 */
export function bookingNights(booking: SpreadBooking | undefined): string[] {
  if (!booking || (booking.type !== 'accommodation' && booking.type !== 'campsite')) return []
  if (!booking.starts_at || !booking.ends_at) return []
  const zone = knownZone(booking.timezone)
  const first = calendarDate(booking.starts_at, zone)
  const last = calendarDate(booking.ends_at, zone)
  const nights: string[] = []
  for (let d = first; d < last && nights.length < 366; d = addDays(d, 1)) nights.push(d)
  return nights.length >= 2 ? nights : []
}

/**
 * The dates an expense counts on, in order. A converted expense linked to a multi-night accommodation
 * booking counts per night (amount / nights, the remainder on the first night); every other expense
 * counts whole on its `spent_on`. Nights outside the trip keep their own date: like any expense dated
 * outside the trip they land in a group without a daily budget (they are not clamped to the trip).
 */
export function chargesOf(expense: Expense, bookings: SpreadBooking[] = []): Charge[] {
  const nights = expense.booking_id && expense.amount_trip_minor !== null ? bookingNights(bookings.find((b) => b.id === expense.booking_id)) : []
  if (nights.length === 0) return [{ expense, date: expense.spent_on, minor: expense.amount_trip_minor, night: null }]
  const parts = splitMinor(expense.amount_trip_minor as number, nights.length)
  return nights.map((date, i) => ({ expense, date, minor: parts[i], night: { n: i + 1, of: nights.length } }))
}

/** Number of nights an expense is spread over, or null when it counts whole on one date. */
export function spreadNights(expense: Expense, bookings: SpreadBooking[] = []): number | null {
  return chargesOf(expense, bookings)[0].night?.of ?? null
}

/** Groups by date; dates on a trip day are labelled "Day N · date", other dates by date alone. Cards sit on `spent_on`, the sums follow the charges (spread nights). */
export function groupExpenses(expenses: Expense[], dayCount: number, tripStart: string | null, bookings: SpreadBooking[] = []): ExpenseGroup[] {
  const dayNumber = new Map<string, number>()
  if (tripStart) for (let i = 0; i < dayCount; i++) dayNumber.set(addDays(tripStart, i), i + 1)
  const cards = new Map<string, Expense[]>()
  const charges = new Map<string, Charge[]>()
  for (const e of expenses) {
    cards.set(e.spent_on, [...(cards.get(e.spent_on) ?? []), e])
    for (const c of chargesOf(e, bookings)) charges.set(c.date, [...(charges.get(c.date) ?? []), c])
  }
  const dates = new Set([...cards.keys(), ...charges.keys()])
  return [...dates].sort().map((date) => {
    const list = cards.get(date) ?? []
    const own = charges.get(date) ?? []
    const n = dayNumber.get(date)
    return {
      key: date,
      tripDay: n !== undefined,
      label: n ? i18n.t('budget:dayLabel', { n, date: dateLabel(date) }) : dateLabel(date),
      expenses: list,
      carried: own.filter((c) => c.night !== null && c.expense.spent_on !== date),
      spentMinor: sumCharges(own),
      unconverted: list.filter((e) => e.amount_trip_minor === null).length,
    }
  })
}

function sumCharges(charges: Charge[]): number {
  return charges.reduce((sum, c) => sum + (c.minor ?? 0), 0)
}

/** Spent on one `spent_on` date; the same sums the budget screen shows for that day's group. */
export function spendOnDate(expenses: Expense[], date: string, bookings: SpreadBooking[] = []): { spentMinor: number; unconverted: number } {
  const charges = expenses.flatMap((e) => chargesOf(e, bookings)).filter((c) => c.date === date)
  return { spentMinor: sumCharges(charges), unconverted: charges.filter((c) => c.minor === null).length }
}

export function totalSpent(expenses: Expense[]): number {
  return expenses.reduce((sum, e) => sum + (e.amount_trip_minor ?? 0), 0)
}

/**
 * "€42.00 of €120.00" (or just the spent amount without a budget) and whether the day is over. The budget is per
 * person: the limit is `budgetMinor` times the `people` joining that day (default one). Still loading (null) or nobody joining means no
 * limit to compare with, so only the spend shows.
 */
export function dailySpendLabel(spentMinor: number, budgetMinor: number | null, currency: string, people: number | null = 1, approx = false): { text: string; over: boolean } {
  const spent = formatPrice(spentMinor, currency)
  if (budgetMinor === null || people === null || people <= 0) return { text: spent, over: false }
  const limit = budgetMinor * people
  const budget = formatPrice(limit, currency)
  return { text: i18n.t('budget:spendOf', { spent, budget: approx ? i18n.t('budget:approx', { amount: budget }) : budget }), over: spentMinor > limit }
}

/**
 * The per-person daily budget in the trip currency, or null when there is nothing comparable: no budget, or a
 * budget in another currency than the trip without a stored ECB rate for that pair (`rate`, see `useBudgetComparison`).
 * With a rate the budget is converted and approximate. A row without a budget currency counts as the trip currency.
 */
export function comparableBudgetMinor(
  trip: { daily_budget_minor?: number | null; daily_budget_currency?: string | null } | undefined,
  tripCurrency: string,
  rate?: BudgetRate | null,
): number | null {
  const minor = trip?.daily_budget_minor ?? null
  if (minor === null) return null
  const currency = trip?.daily_budget_currency
  if (!currency || currency === tripCurrency) return minor
  return convertBudgetMinor(minor, currency, tripCurrency, rate)
}

/** Whether the trip has a daily budget in another currency than its own (the comparison then needs an exchange rate). */
export function budgetNeedsRate(
  trip: { daily_budget_minor?: number | null; daily_budget_currency?: string | null } | undefined,
  tripCurrency: string,
): boolean {
  const currency = trip?.daily_budget_currency
  return trip?.daily_budget_minor != null && !!currency && currency !== tripCurrency
}

/** The per-person daily budget in the trip currency through the ECB rate; null when the rate does not belong to this pair of currencies. Approximate: rounded to the minor unit. */
export function convertBudgetMinor(minor: number, from: string, to: string, rate: BudgetRate | null | undefined): number | null {
  if (!rate || rate.from_currency !== from || rate.to_currency !== to) return null
  const factor = Number(rate.rate)
  if (!Number.isFinite(factor) || factor <= 0) return null
  return Math.round(minor * factor * 10 ** (currencyExponent(to) - currencyExponent(from)))
}
