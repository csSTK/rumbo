import type { Expense } from './api'
import { computeBalances, flowsFromExpenses } from './balances'
import type { Settlement } from './settlements'

/**
 * My numbers for the budget page, from the same local data and balance math as BalancesSection, so
 * my balance here equals the one the section shows for me. Only split expenses count, as they do
 * for balances; amounts are minor units of the trip currency.
 */
export interface MySummaryInput {
  me: string
  members: string[]
  expenses: Expense[]
  settlements: Pick<Settlement, 'from_user_id' | 'to_user_id' | 'amount_minor'>[]
  /** The trip's first day (YYYY-MM-DD), or null when the trip has no start date. */
  tripStart: string | null
  /** Number of trip days. */
  dayCount: number
  /** Local calendar date (YYYY-MM-DD) of today; injected so the average is testable. */
  today: string
}

const DAY_MS = 86_400_000

/** Whole days from `from` to `to` (both YYYY-MM-DD), calendar arithmetic in UTC. */
function daysBetween(from: string, to: string): number {
  const utc = (date: string) => {
    const [y, m, d] = date.split('-').map(Number)
    return Date.UTC(y, m - 1, d)
  }
  return Math.round((utc(to) - utc(from)) / DAY_MS)
}

export interface MySummary {
  paidMinor: number
  shareMinor: number
  balanceMinor: number
  /**
   * Share divided by the trip days elapsed so far (today included, capped at the trip's day count;
   * after the trip the whole trip counts). Null before the trip starts, without days or start date.
   */
  averageDailyMinor: number | null
}

export function mySummary({ me, members, expenses, settlements, tripStart, dayCount, today }: MySummaryInput): MySummary {
  const { flows } = flowsFromExpenses(expenses)
  const balances = computeBalances(
    members,
    flows,
    settlements.map((s) => ({ from: s.from_user_id, to: s.to_user_id, amount: s.amount_minor })),
  )
  let paidMinor = 0
  let shareMinor = 0
  for (const f of flows) {
    if (f.payer === me) paidMinor += f.total
    shareMinor += f.shares[me] ?? 0
  }
  const elapsed = tripStart === null ? -1 : daysBetween(tripStart, today) + 1
  const averageDays = Math.min(elapsed, dayCount)
  return {
    paidMinor,
    shareMinor,
    balanceMinor: balances[me] ?? 0,
    averageDailyMinor: averageDays > 0 ? Math.round(shareMinor / averageDays) : null,
  }
}
