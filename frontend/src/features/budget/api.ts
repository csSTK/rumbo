import { i18n } from '../../shared/i18n'

export const CATEGORIES = ['accommodation', 'transport', 'fuel', 'food', 'activities', 'tolls', 'other'] as const
export type Category = (typeof CATEGORIES)[number]

export const isCategory = (value: string): value is Category => (CATEGORIES as readonly string[]).includes(value)

/** Translated category name. Not reactive on its own: the calling component must use `useTranslation`. */
export function categoryLabel(category: string): string {
  return isCategory(category) ? i18n.t(`budget:category.${category}`) : category
}

export const SPLIT_METHODS = ['none', 'equal', 'shares', 'exact'] as const
export type SplitMethod = (typeof SPLIT_METHODS)[number]

/** One participant of a split as sent: equal = user only, shares = `weight`, exact = `amount_minor` (expense currency). */
export interface ShareInput {
  user_id: string
  weight?: number
  amount_minor?: number
}

/** A share as stored: `share_minor` (trip currency) is only known once the server has computed it. */
export interface Share {
  user_id: string
  share_minor: number | null
  weight: number | null
}

/** An expense as the UI sees it: the sync row without the tombstone. */
export interface Expense {
  id: string
  version: number
  trip_id: string
  day_id: string | null
  booking_id: string | null
  paid_by_user_id: string | null
  category: string
  amount_minor: number
  currency: string
  /** In the trip currency; null for a foreign-currency expense the server has not converted yet. */
  amount_trip_minor: number | null
  fx_rate: string | null
  spent_on: string
  note: string | null
  split_method: string
  shares: Share[]
  created_at?: string
}

/** The editable columns of a create (what the sync push sends besides the trip id). */
export interface ExpenseInput {
  day_id: string | null
  booking_id: string | null
  paid_by_user_id: string | null
  category: Category
  amount_minor: number
  currency: string
  spent_on: string
  note: string | null
  split_method: SplitMethod
  shares: ShareInput[]
}

/** Shares of an expense as input for editing: weights stay, exact amounts go back to the expense currency. */
export function sharesToInput(expense: Expense): ShareInput[] {
  if (expense.split_method === 'shares') {
    return expense.shares.map((s) => ({ user_id: s.user_id, weight: s.weight ?? 1 }))
  }
  if (expense.split_method !== 'exact') return expense.shares.map((s) => ({ user_id: s.user_id }))
  const trip = expense.amount_trip_minor
  if (trip === null || trip <= 0 || expense.shares.some((s) => s.share_minor === null)) return []
  const out = expense.shares.map((s) => ({
    user_id: s.user_id,
    amount_minor: Math.round(((s.share_minor ?? 0) * expense.amount_minor) / trip),
  }))
  // Rounding must not break the sum: the largest share absorbs the difference.
  const diff = expense.amount_minor - out.reduce((sum, s) => sum + s.amount_minor, 0)
  if (diff !== 0 && out.length > 0) {
    const biggest = out.reduce((a, b) => (b.amount_minor > a.amount_minor ? b : a))
    biggest.amount_minor += diff
  }
  return out
}

/** ECB rate from the daily budget's currency to the trip currency (`GET /trips/{id}/budget-rate`); `rate` is major units of `to_currency` per 1 `from_currency`. */
export interface BudgetRate {
  from_currency: string
  to_currency: string
  rate: string
  rate_date: string | null
}

export const budgetRateKey = (tripId: string) => `budget-rate:${tripId}`
