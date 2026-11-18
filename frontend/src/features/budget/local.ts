import type { RumboDb, SyncedRow } from '../../shared/offline/db'
import { enqueueChange } from '../../shared/offline/outbox'
import type { Expense, ExpenseInput, Share } from './api'

/**
 * Expenses as the UI sees them: read from Dexie, written to Dexie plus the outbox (same code online
 * and offline; the sync engine pushes). The trip-currency amount is the server's; until it has
 * converted a foreign-currency expense, `amount_trip_minor` is null.
 */

const live = (row: SyncedRow) => !row.deleted_at

function toExpense(row: SyncedRow, tripCurrency: string): Expense {
  const r = row as unknown as Partial<Expense> & { shares?: Partial<Share>[] }
  const amount = r.amount_minor ?? 0
  const currency = r.currency ?? tripCurrency
  return {
    day_id: null,
    booking_id: null,
    paid_by_user_id: null,
    category: 'other',
    fx_rate: null,
    note: null,
    split_method: 'none',
    spent_on: '',
    ...r,
    id: row.id,
    version: row.version,
    trip_id: row.trip_id as string,
    amount_minor: amount,
    currency,
    amount_trip_minor: r.amount_trip_minor ?? (currency === tripCurrency ? amount : null),
    shares: (r.shares ?? []).map((s) => ({
      user_id: s.user_id as string,
      share_minor: s.share_minor ?? null,
      weight: s.weight ?? null,
    })),
  }
}

/** Oldest day first; within a day in the order they were added. */
function byDate(a: Expense, b: Expense): number {
  if (a.spent_on !== b.spent_on) return a.spent_on < b.spent_on ? -1 : 1
  return (a.created_at ?? '￿') < (b.created_at ?? '￿') ? -1 : a.created_at === b.created_at ? 0 : 1
}

export async function readExpenses(db: RumboDb, tripId: string, tripCurrency: string): Promise<Expense[]> {
  const trip = await db.trips.get(tripId)
  if (!trip || !live(trip)) return []
  return (await db.expenses.where('trip_id').equals(tripId).toArray())
    .filter(live)
    .map((row) => toExpense(row, tripCurrency))
    .sort(byDate)
}

/** Queues a new expense; returns its id. The server converts the amount and computes the shares. */
export async function writeCreateExpense(db: RumboDb, tripId: string, input: ExpenseInput): Promise<string> {
  const id = crypto.randomUUID()
  await enqueueChange(db, 'expenses', id, { trip_id: tripId, ...input })
  return id
}

export async function writeDeleteExpense(db: RumboDb, id: string): Promise<void> {
  if (!(await db.expenses.get(id))) return
  await enqueueChange(db, 'expenses', id, {}, { deleted: true })
}

/** Fields that change the server's conversion (amount, currency, date, payer, split). */
const CONVERSION_FIELDS: ReadonlyArray<keyof ExpenseInput> = [
  'amount_minor', 'currency', 'spent_on', 'paid_by_user_id', 'split_method', 'shares',
]

/**
 * Queues changes to an expense (only the given columns). When a change affects the conversion, the
 * server's converted amount belongs to the old values, so it is dropped locally until the next sync;
 * it is never sent. A note or category change keeps it.
 */
export async function writeUpdateExpense(db: RumboDb, id: string, changes: Partial<ExpenseInput>): Promise<void> {
  if (!(await db.expenses.get(id))) return
  await enqueueChange(db, 'expenses', id, changes)
  if (CONVERSION_FIELDS.some((field) => field in changes)) {
    await db.expenses.update(id, { amount_trip_minor: null, fx_rate: null })
  }
}
