import { i18n } from '../../shared/i18n'
import { formatPrice } from '../bookings/api'
import { weekdayDate } from '../bookings/dates'
import type { TodayPick } from '../trips/today/pickToday'
import type { Expense } from './api'

export interface ExpenseGroup {
  key: string
  label: string
  /** Whether the date falls on one of the trip's days (only those have a daily budget). */
  tripDay: boolean
  expenses: Expense[]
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

/** Groups by `spent_on`; dates on a trip day are labelled "Day N · date", other dates by date alone. */
export function groupExpenses(expenses: Expense[], dayCount: number, tripStart: string | null): ExpenseGroup[] {
  const dayNumber = new Map<string, number>()
  if (tripStart) for (let i = 0; i < dayCount; i++) dayNumber.set(addDays(tripStart, i), i + 1)
  const byDay = new Map<string, Expense[]>()
  for (const e of expenses) byDay.set(e.spent_on, [...(byDay.get(e.spent_on) ?? []), e])
  return [...byDay.keys()].sort().map((date) => {
    const list = byDay.get(date)!
    const n = dayNumber.get(date)
    return {
      key: date,
      tripDay: n !== undefined,
      label: n ? i18n.t('budget:dayLabel', { n, date: dateLabel(date) }) : dateLabel(date),
      expenses: list,
      ...spendOf(list),
    }
  })
}

function spendOf(list: Expense[]): { spentMinor: number; unconverted: number } {
  return { spentMinor: totalSpent(list), unconverted: list.filter((e) => e.amount_trip_minor === null).length }
}

/** Spent on one `spent_on` date; the same sums the budget screen shows for that day's group. */
export function spendOnDate(expenses: Expense[], date: string): { spentMinor: number; unconverted: number } {
  return spendOf(expenses.filter((e) => e.spent_on === date))
}

export function totalSpent(expenses: Expense[]): number {
  return expenses.reduce((sum, e) => sum + (e.amount_trip_minor ?? 0), 0)
}

/** "€42.00 of €60.00" (or just the spent amount without a budget) and whether the day is over. */
export function dailySpendLabel(spentMinor: number, budgetMinor: number | null, currency: string): { text: string; over: boolean } {
  const spent = formatPrice(spentMinor, currency)
  if (budgetMinor === null) return { text: spent, over: false }
  return { text: i18n.t('budget:spendOf', { spent, budget: formatPrice(budgetMinor, currency) }), over: spentMinor > budgetMinor }
}
