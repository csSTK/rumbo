export const CATEGORIES = ['accommodation', 'transport', 'fuel', 'food', 'activities', 'tolls', 'other'] as const
export type Category = (typeof CATEGORIES)[number]

export const CATEGORY_LABEL: Record<Category, string> = {
  accommodation: 'Accommodation',
  transport: 'Transport',
  fuel: 'Fuel',
  food: 'Food',
  activities: 'Activities',
  tolls: 'Tolls',
  other: 'Other',
}

export const isCategory = (value: string): value is Category => (CATEGORIES as readonly string[]).includes(value)

export function categoryLabel(category: string): string {
  return isCategory(category) ? CATEGORY_LABEL[category] : category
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
