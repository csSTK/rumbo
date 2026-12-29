import type { TFunction } from 'i18next'
import { SYNC_TABLES } from './db'

type T = TFunction<'offline'>

const KNOWN_TABLES: readonly string[] = SYNC_TABLES

/** Server refusal codes with their own reason text (`refusals.<code>`); others get `refusals.unknown`. */
const KNOWN_REFUSALS = [
  'forbidden', 'not_found', 'invalid', 'conflict', 'error', 'read_only', 'id_taken', 'place_limit', 'place_quota',
  'already_absent', 'booking_no_price', 'trip_currency_locked', 'fuel_settings_not_applicable', 'fuel_price_missing',
  'UNKNOWN_CURRENCY', 'FX_RATE_UNAVAILABLE', 'AMOUNT_TOO_LARGE',
]

/** Name of a synced table for a sentence ("A change (trip) ..."); a table the app doesn't know reads as "item". */
export function tableLabel(table: string, t: T): string {
  return t(KNOWN_TABLES.includes(table) ? `tables.${table}` : 'tables.other')
}

/** Why the server refused a change, in the UI language; an unknown code is shown only as a fallback. */
export function refusalReason(code: string, t: T): string {
  return KNOWN_REFUSALS.includes(code) ? t(`refusals.${code}`) : t('refusals.unknown', { code })
}
