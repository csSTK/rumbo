import type { Expense } from './api'

/**
 * Balances and settle-up, computed on the device the way the server does it (see
 * backend/src/rumbo/budget/balances.py), so they work offline. All amounts are minor units of the
 * trip currency. Balance = paid - owed + settlements sent - settlements received; positive means
 * the group owes that member.
 */

export interface ExpenseFlow {
  payer: string
  total: number
  shares: Record<string, number>
}

export interface Transfer {
  from: string
  to: string
  amount: number
}

export function computeBalances(
  members: Iterable<string>,
  expenses: Iterable<ExpenseFlow>,
  settlements: Iterable<Transfer>,
): Record<string, number> {
  const balances: Record<string, number> = {}
  for (const m of members) balances[m] = 0
  const add = (user: string, delta: number) => {
    balances[user] = (balances[user] ?? 0) + delta
  }
  for (const e of expenses) {
    const entries = Object.entries(e.shares)
    if (entries.length === 0) continue // not split: a personal expense
    add(e.payer, e.total)
    for (const [user, share] of entries) add(user, -share)
  }
  for (const s of settlements) {
    add(s.from, s.amount)
    add(s.to, -s.amount)
  }
  return balances
}

const byAmountThenId = (a: [string, number], b: [string, number]) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)

/** Greedy: the biggest debtor pays the biggest creditor as much as possible (at most n-1 transfers). */
export function suggestTransfers(balances: Record<string, number>): Transfer[] {
  const entries = Object.entries(balances)
  let creditors = entries.filter(([, b]) => b > 0).sort(byAmountThenId)
  let debtors = entries.filter(([, b]) => b < 0).map(([u, b]): [string, number] => [u, -b]).sort(byAmountThenId)
  const transfers: Transfer[] = []
  while (creditors.length > 0 && debtors.length > 0) {
    const [creditor, owed] = creditors[0]
    const [debtor, owes] = debtors[0]
    const amount = Math.min(owed, owes)
    transfers.push({ from: debtor, to: creditor, amount })
    creditors[0] = [creditor, owed - amount]
    debtors[0] = [debtor, owes - amount]
    creditors = creditors.filter((p) => p[1] > 0).sort(byAmountThenId)
    debtors = debtors.filter((p) => p[1] > 0).sort(byAmountThenId)
  }
  return transfers
}

/**
 * The split expenses that count. A split expense the server has not converted or split yet
 * (offline, or a foreign currency) is `pending`: it joins the balances after the next sync.
 */
export function flowsFromExpenses(expenses: Expense[]): { flows: ExpenseFlow[]; pending: number } {
  const flows: ExpenseFlow[] = []
  let pending = 0
  for (const e of expenses) {
    if (e.split_method === 'none' || e.shares.length === 0) continue
    const ready = e.paid_by_user_id !== null && e.amount_trip_minor !== null && e.shares.every((s) => s.share_minor !== null)
    if (!ready) {
      if (e.paid_by_user_id !== null) pending += 1
      continue
    }
    flows.push({
      payer: e.paid_by_user_id as string,
      total: e.amount_trip_minor as number,
      shares: Object.fromEntries(e.shares.map((s) => [s.user_id, s.share_minor as number])),
    })
  }
  return { flows, pending }
}
