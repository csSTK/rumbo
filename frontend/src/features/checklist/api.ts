import { apiFetch } from '../../shared/api/apiFetch'
import { compareNullableCategories } from './categories'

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

/** Groups: preset categories in their fixed order, then custom ones alphabetically, no category last; items keep the list order. */
export function groupByCategory(items: ChecklistItem[]): ChecklistGroup[] {
  const groups: ChecklistGroup[] = []
  for (const item of items) {
    let group = groups.find((g) => g.category === item.category)
    if (!group) groups.push((group = { category: item.category, items: [] }))
    group.items.push(item)
  }
  return groups.sort((a, b) => compareNullableCategories(a.category, b.category))
}

export interface SuggestedItem {
  title: string
  category: string | null
  quantity: number | null
}

export const PARTIES = ['solo', 'couple', 'friends', 'family'] as const
export type Party = (typeof PARTIES)[number]
export const OCCASION_MAX = 300

export interface SuggestionContext {
  party?: Party
  /** Free text, at most OCCASION_MAX characters. */
  occasion?: string
  /** Opened from the Mine view: ideas for my own bag. */
  for_me: boolean
}

/** AI packing suggestions for the trip; nothing is saved by the server. */
export const fetchSuggestions = (tripId: string, context: SuggestionContext) =>
  apiFetch<{ items: SuggestedItem[] }>(`/trips/${tripId}/checklist/suggestions`, {
    method: 'POST',
    body: JSON.stringify(context),
  })
