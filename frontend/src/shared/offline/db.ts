import Dexie, { type EntityTable } from 'dexie'

/** Synced tables, in the order the server applies a batch (parents before children). */
export const SYNC_TABLES = ['trips', 'places', 'days', 'stops', 'route_legs'] as const
export type SyncTableName = (typeof SYNC_TABLES)[number]

/** A server row as stored locally: same shape as the API (`version`, `deleted_at` tombstone). */
export interface SyncedRow {
  id: string
  version: number
  deleted_at?: string | null
  [column: string]: unknown
}

export interface Membership {
  trip_id: string
  role: 'owner' | 'editor' | 'viewer'
}

/** One pending local write. `key` is `${table}:${id}`, so edits to one row coalesce. */
export interface OutboxEntry {
  key: string
  table: SyncTableName
  id: string
  /** Version the client last saw; null = create. Kept from the first edit. */
  base_version: number | null
  deleted: boolean
  /** Changed columns (all columns for a create). */
  data: Record<string, unknown>
  /** Bumped on every write, so a push result never removes an entry edited while in flight. */
  rev: number
  /** The local row before the first edit (null = none), restored if the server refuses the change. */
  before?: SyncedRow | null
  /** Set when the server answered `conflict`; `row` is the server's row (null if it sent none). Held back from pushes. */
  conflict?: { row: SyncedRow | null }
}

export class RumboDb extends Dexie {
  trips!: EntityTable<SyncedRow, 'id'>
  days!: EntityTable<SyncedRow, 'id'>
  stops!: EntityTable<SyncedRow, 'id'>
  places!: EntityTable<SyncedRow, 'id'>
  route_legs!: EntityTable<SyncedRow, 'id'>
  memberships!: EntityTable<Membership, 'trip_id'>
  outbox!: EntityTable<OutboxEntry, 'key'>
  meta!: EntityTable<{ key: string; value: unknown }, 'key'>

  constructor(name = 'rumbo') {
    super(name)
    this.version(1).stores({
      trips: 'id',
      days: 'id, trip_id',
      stops: 'id, day_id',
      places: 'id',
      route_legs: 'id, trip_id',
      memberships: 'trip_id',
      outbox: 'key, table',
      meta: 'key',
    })
  }

  async getMeta<T>(key: string): Promise<T | undefined> {
    return (await this.meta.get(key))?.value as T | undefined
  }

  async setMeta(key: string, value: unknown): Promise<void> {
    await this.meta.put({ key, value })
  }

  /** Wipe everything (sign-out: another user may sign in on this device). */
  async clearAll(): Promise<void> {
    await this.transaction('rw', this.tables, async () => {
      await Promise.all(this.tables.map((t) => t.clear()))
    })
  }
}

/** The app's database. */
export const db = new RumboDb()
