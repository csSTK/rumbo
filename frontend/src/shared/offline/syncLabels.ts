import type { TFunction } from 'i18next'
import { SYNC_TABLES, type SyncTableName } from './db'

type T = TFunction<'offline'>

const KNOWN_TABLES: readonly string[] = SYNC_TABLES

/** Server refusal codes with their own reason text (`refusals.<code>`); others get `refusals.unknown`. */
const KNOWN_REFUSALS = [
  'forbidden', 'not_found', 'invalid', 'conflict', 'error', 'read_only', 'id_taken', 'place_limit', 'place_quota',
  'already_absent', 'booking_no_price', 'trip_currency_locked', 'fuel_settings_not_applicable', 'fuel_price_missing',
  'UNKNOWN_CURRENCY', 'FX_RATE_UNAVAILABLE', 'restore_impossible', 'former_member_entry',
]

/** Refusals that may pass by themselves (no rate yet, a daily quota): a kept change with one of them offers "Try again". */
export const TEMPORARY_REFUSALS: readonly string[] = ['FX_RATE_UNAVAILABLE', 'place_quota']

/** Name of a synced table for a sentence ("A change (trip) ..."); a table the app doesn't know reads as "item". */
export function tableLabel(table: string, t: T): string {
  return t(KNOWN_TABLES.includes(table) ? `tables.${table}` : 'tables.other')
}

/** Why the server refused a change, in the UI language; an unknown code is shown only as a fallback. */
export function refusalReason(code: string, t: T): string {
  return KNOWN_REFUSALS.includes(code) ? t(`refusals.${code}`) : t('refusals.unknown', { code })
}

/**
 * The columns a client writes per synced table (its outbox `data` keys, bar `id` and the
 * bookkeeping columns the conflict view never lists). Mirrors the write schemas of the backend
 * (`trips/schemas.py`, `trips/itinerary_schemas.py`, `bookings/schemas.py`, `budget/schemas.py`,
 * `checklist/schemas.py`, `wishlist/schemas.py`, `sync/schemas.py`, `places` create). Every column
 * here needs a `fields.<column>` label in each UI language (see `fieldLabels.test.ts`).
 * Server-owned tables (`route_legs`, `transport_status`) have none.
 */
export const CLIENT_WRITABLE_COLUMNS: Record<SyncTableName, readonly string[]> = {
  trips: [
    'title', 'start_date', 'end_date', 'travel_style', 'vehicle_profile', 'max_drive_minutes_per_day',
    'vehicle_height_m', 'vehicle_width_m', 'vehicle_length_m', 'vehicle_weight_t', 'ev_range_km',
    'daily_budget_minor', 'daily_budget_currency', 'currency', 'cover_image_url', 'destination_place_id',
    'origin_place_id', 'fuel_consumption_per_100', 'fuel_price', 'fuel_price_currency',
  ],
  places: [
    'name', 'longitude', 'latitude', 'address', 'country_code', 'timezone', 'category', 'opening_hours',
    'price_hint_minor', 'price_hint_currency',
  ],
  stays: ['place_id', 'nights', 'notes', 'position'],
  lodgings: ['place_id', 'notes', 'booking_id'],
  days: ['title', 'notes', 'position', 'stay_id', 'lodging_id', 'overnight_stop_id'],
  day_absences: ['day_id', 'user_id'],
  stops: ['day_id', 'place_id', 'kind', 'planned_arrival', 'planned_departure', 'duration_minutes', 'notes', 'position', 'hours_confirmed_for'],
  bookings: [
    'type', 'stop_id', 'provider', 'confirmation_code', 'starts_at', 'ends_at', 'start_place_id', 'end_place_id',
    'timezone', 'price_minor', 'currency', 'details', 'traveller_ids',
  ],
  route_legs: [],
  expenses: [
    'day_id', 'booking_id', 'paid_by_user_id', 'category', 'amount_minor', 'currency', 'spent_on', 'note',
    'split_method', 'shares',
  ],
  settlements: ['from_user_id', 'to_user_id', 'amount_minor', 'settled_on'],
  checklist_items: ['title', 'category', 'quantity', 'assignee_user_id', 'checked_at', 'position', 'private'],
  wishlist_items: ['place_id', 'note', 'category', 'position'],
  journal_entries: ['text'],
  private_notes: ['text'],
  transport_status: [],
}

/** Tables whose deleted row the server can bring back ('Keep mine' sends `restore`); mirrors `SyncTable.restore` in backend/src/rumbo/sync/tables.py. Any other deleted row can only be accepted as deleted. */
export const RESTORABLE_TABLES: readonly string[] = ['stops', 'bookings', 'expenses', 'wishlist_items']
