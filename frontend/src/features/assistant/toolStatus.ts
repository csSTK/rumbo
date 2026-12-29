/** Chat tools that have a status phrase (`assistant:tool.<name>`); toolStatus.test.ts checks them against the backend. */
export const STATUS_TOOLS = [
  'get_trip',
  'get_day',
  'search_places',
  'search_nearby',
  'search_accommodation',
  'search_travel',
  'get_route_leg',
  'run_feasibility',
  'get_budget_summary',
  'get_weather',
  'get_bookings',
  'propose_changes',
  'propose_expense',
  'propose_checklist_items',
  'set_lodging',
  'set_stay_nights',
] as const

/** Catalog key of the friendly phrase for a running tool; unknown tools get the generic one, never the raw name. */
export const toolStatusKey = (name: string): string =>
  (STATUS_TOOLS as readonly string[]).includes(name) ? `tool.${name}` : 'tool.fallback'
