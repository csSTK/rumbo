import type { RumboDb, SyncedRow } from '../../shared/offline/db'
import { enqueueChange } from '../../shared/offline/outbox'

/** A payment between two members, in the trip currency. */
export interface Settlement {
  id: string
  version: number
  trip_id: string
  from_user_id: string
  to_user_id: string
  amount_minor: number
  currency: string
  settled_on: string
  created_at?: string
}

/** What a create sends besides the trip id (the server sets the currency). */
export interface SettlementInput {
  from_user_id: string
  to_user_id: string
  amount_minor: number
  settled_on: string
}

function toSettlement(row: SyncedRow, tripCurrency: string): Settlement {
  const r = row as unknown as Partial<Settlement>
  return {
    from_user_id: '',
    to_user_id: '',
    amount_minor: 0,
    settled_on: '',
    ...r,
    id: row.id,
    version: row.version,
    trip_id: row.trip_id as string,
    currency: r.currency ?? tripCurrency,
  }
}

function newestFirst(a: Settlement, b: Settlement): number {
  if (a.settled_on !== b.settled_on) return a.settled_on < b.settled_on ? 1 : -1
  const [x, y] = [a.created_at ?? '￿', b.created_at ?? '￿']
  return x === y ? 0 : x < y ? 1 : -1
}

/** Newest first. Written to Dexie and the outbox like expenses; the engine pushes. */
export async function readSettlements(db: RumboDb, tripId: string, tripCurrency: string): Promise<Settlement[]> {
  const trip = await db.trips.get(tripId)
  if (!trip || trip.deleted_at) return []
  return (await db.settlements.where('trip_id').equals(tripId).toArray())
    .filter((r) => !r.deleted_at)
    .map((r) => toSettlement(r, tripCurrency))
    .sort(newestFirst)
}

export async function writeCreateSettlement(db: RumboDb, tripId: string, input: SettlementInput): Promise<string> {
  const id = crypto.randomUUID()
  await enqueueChange(db, 'settlements', id, { trip_id: tripId, ...input })
  return id
}

/** Undo: settlements are never edited, only created or deleted. */
export async function writeDeleteSettlement(db: RumboDb, id: string): Promise<void> {
  if (!(await db.settlements.get(id))) return
  await enqueueChange(db, 'settlements', id, {}, { deleted: true })
}
