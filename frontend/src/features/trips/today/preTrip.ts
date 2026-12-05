import { computeBalances, type ExpenseFlow, suggestTransfers, type Transfer } from '../../budget/balances'
import type { ChecklistItem } from '../../checklist/api'
import type { VaultDocument } from '../../documents/api'

export interface PackingProgress {
  total: number
  checked: number
  /** Items assigned to me. */
  mineTotal: number
  mineChecked: number
}

export function packingProgress(items: ChecklistItem[], meId: string | null | undefined): PackingProgress {
  const mine = meId ? items.filter((i) => i.assignee_user_id === meId) : []
  return {
    total: items.length,
    checked: items.filter((i) => i.checked_at).length,
    mineTotal: mine.length,
    mineChecked: mine.filter((i) => i.checked_at).length,
  }
}

/** Vault documents (not tied to another trip) that expire on or before the trip's last day (its start when no end), soonest first. Expired ones included. */
export function expiringDocuments(docs: VaultDocument[], tripId: string, start: string | null, end: string | null): VaultDocument[] {
  const limit = end ?? start
  if (!limit) return []
  return docs
    .filter((d) => d.expires_on && d.expires_on <= limit && (d.trip_id === null || d.trip_id === tripId))
    .sort((a, b) => (a.expires_on as string).localeCompare(b.expires_on as string))
}

/** Suggested transfers still open and my balance in minor units (positive: the group owes me). */
export function balanceSummary(
  members: string[],
  flows: ExpenseFlow[],
  settlements: Transfer[],
  meId: string | null | undefined,
): { open: number; mine: number } {
  const balances = computeBalances(members, flows, settlements)
  return { open: suggestTransfers(balances).length, mine: meId ? (balances[meId] ?? 0) : 0 }
}
