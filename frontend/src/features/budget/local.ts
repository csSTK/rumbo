import type { RumboDb, SyncedRow } from '../../shared/offline/db'
import { enqueueChange } from '../../shared/offline/outbox'
import { calendarDate, knownZone } from '../../shared/dates/calendar'
import type { Category, Expense, ExpenseInput, Share } from './api'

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

/** Booking type -> expense category (as the server's `create_expense_from_booking`). */
const BOOKING_CATEGORY: Record<string, Category> = {
  accommodation: 'accommodation',
  campsite: 'accommodation',
  flight: 'transport',
  train: 'transport',
  bus: 'transport',
  ferry: 'transport',
  car_rental: 'transport',
  activity: 'activities',
}

export interface BookingExpenseSource {
  id: string
  type: string
  provider?: string | null
  price_minor?: number | null
  currency?: string | null
  starts_at?: string | null
  timezone?: string | null
  traveller_ids?: string[]
}

/**
 * The expense a booking's price turns into, with the server rules of `POST /bookings/{id}/expense`:
 * paid by me, dated on the booking's local start date (its zone, UTC fallback; without a start the trip's
 * first day, else today), equal split among the booking's travellers, else the day's participants
 * (`participantIds`, null/empty = everyone). null without a price or without a payer.
 */
export function bookingExpenseInput(
  booking: BookingExpenseSource,
  ctx: { meId: string | undefined; tripStart: string | null; participantIds: string[] | null },
): ExpenseInput | null {
  if (booking.price_minor == null || !booking.currency || !ctx.meId) return null
  const spentOn = booking.starts_at
    ? calendarDate(booking.starts_at, knownZone(booking.timezone) ?? 'UTC')
    : (ctx.tripStart ?? new Date().toISOString().slice(0, 10))
  const people = booking.traveller_ids?.length ? booking.traveller_ids : (ctx.participantIds ?? [])
  return {
    day_id: null,
    booking_id: booking.id,
    paid_by_user_id: ctx.meId,
    category: BOOKING_CATEGORY[booking.type] ?? 'other',
    amount_minor: booking.price_minor,
    currency: booking.currency,
    spent_on: spentOn,
    note: booking.provider ?? null,
    split_method: 'equal',
    shares: people.map((user_id) => ({ user_id })),
  }
}

/** The id of the live (not deleted) expense linked to the booking, or null. */
export async function readBookingExpense(db: RumboDb, bookingId: string): Promise<string | null> {
  const row = (await db.expenses.toArray()).find((e) => !e.deleted_at && (e as { booking_id?: string | null }).booking_id === bookingId)
  return row?.id ?? null
}

/**
 * Queues the expense of a booking through the outbox unless a live expense already links to it
 * (checked and written in one transaction, so a double tap creates one). Returns the new id, or null
 * when one exists.
 */
export async function writeCreateExpenseFromBooking(db: RumboDb, tripId: string, input: ExpenseInput): Promise<string | null> {
  if (!input.booking_id) return null
  const bookingId = input.booking_id
  return db.transaction('rw', [db.expenses, db.outbox, db.meta], async () => {
    if (await readBookingExpense(db, bookingId)) return null
    return writeCreateExpense(db, tripId, input)
  })
}
