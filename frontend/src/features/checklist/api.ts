import { apiFetch } from '../../shared/api/apiFetch'

/** A packing-list item as the UI sees it (a row of the synced `checklist_items` table). */
export interface ChecklistItem {
  id: string
  version: number
  trip_id: string
  title: string
  category: string | null
  /** 1..999, null = no quantity. */
  quantity: number | null
  assignee_user_id: string | null
  /** Set = a private item of that member (only they see it; always assigned to them). Null = shared. */
  private_user_id: string | null
  /** Set = checked. The server stamps the time and the checker. */
  checked_at: string | null
  /** Null after the checker left the trip, or before the server has stamped a local check. */
  checked_by_user_id: string | null
  position: number
}

export const TITLE_MAX = 200
export const CATEGORY_MAX = 50
export const QUANTITY_MAX = 999

export interface ChecklistGroup {
  /** Null = items without a category. */
  category: string | null
  items: ChecklistItem[]
}

/** Groups in the order of their first item; items keep the list order; no category goes last. */
export function groupByCategory(items: ChecklistItem[]): ChecklistGroup[] {
  const groups: ChecklistGroup[] = []
  for (const item of items) {
    let group = groups.find((g) => g.category === item.category)
    if (!group) groups.push((group = { category: item.category, items: [] }))
    group.items.push(item)
  }
  return [...groups.filter((g) => g.category !== null), ...groups.filter((g) => g.category === null)]
}

export interface SuggestedItem {
  title: string
  category: string | null
  quantity: number | null
}

/** AI packing suggestions for the trip; nothing is saved by the server. */
export const fetchSuggestions = (tripId: string) =>
  apiFetch<{ items: SuggestedItem[] }>(`/trips/${tripId}/checklist/suggestions`, { method: 'POST' })
