/** Shared mock rows for specs, so each spec does not re-declare them and drift. */

const STAMP = '2026-11-09T10:00:00Z'

/** A live expense row as the sync pull returns it: paid by u1 in EUR, no split. `extra` overrides any field. */
export function expense(
  tripId: string,
  id: string,
  spentOn: string,
  amountMinor: number,
  note: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id, version: 1, trip_id: tripId, day_id: null, booking_id: null, paid_by_user_id: 'u1', category: 'food',
    amount_minor: amountMinor, currency: 'EUR', amount_trip_minor: amountMinor, fx_rate: '1', spent_on: spentOn, note,
    split_method: 'none', shares: [], created_at: STAMP, updated_at: STAMP, deleted_at: null,
    ...extra,
  }
}

/** The signed-in user (`GET /api/auth/me`) with the German UI language selected. */
export const germanMe = {
  id: 'u1', email: 'ada@example.com', display_name: 'Ada', home_currency: 'EUR', locale: 'de', theme: 'system',
}
