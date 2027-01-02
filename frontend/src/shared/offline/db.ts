import Dexie, { liveQuery, type EntityTable } from 'dexie'
import { DEVICE_META_KEYS, USER_KEY, WIPE_KEY } from './userKey'

/** Synced tables, in the order the server applies a batch (parents before children). */
export const SYNC_TABLES = ['trips', 'places', 'stays', 'lodgings', 'days', 'day_absences', 'stops', 'bookings', 'route_legs', 'expenses', 'settlements', 'checklist_items', 'wishlist_items', 'journal_entries', 'private_notes', 'transport_status'] as const
export type SyncTableName = (typeof SYNC_TABLES)[number]

/** Synced tables without a trip of their own: trips (keyed by id) and the shared places. */
const UNSCOPED_TABLES: readonly string[] = ['trips', 'places']
/** Synced tables scoped by `day_id` (their trip is the day's). */
export const DAY_SCOPED_TABLES: readonly SyncTableName[] = ['stops', 'journal_entries']
/** Every other synced table is scoped by `trip_id`: a new SYNC_TABLES entry is dropped with its trip by default. */
export const TRIP_SCOPED_TABLES: readonly SyncTableName[] = SYNC_TABLES.filter(
  (t) => !UNSCOPED_TABLES.includes(t) && !DAY_SCOPED_TABLES.includes(t),
)
export const isTripScoped = (table: string): boolean => (TRIP_SCOPED_TABLES as readonly string[]).includes(table)
export const isDayScoped = (table: string): boolean => (DAY_SCOPED_TABLES as readonly string[]).includes(table)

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
  /** Set on the entries an undo queued: which undo, and what it wrote. Anything else in the entry is the user's. */
  undo?: { group: string; wrote: Record<string, unknown>; deleted: boolean }
  key: string
  table: SyncTableName
  id: string
  /** Version the client last saw; null = create. Kept from the first edit. */
  base_version: number | null
  deleted: boolean
  /** Changed columns (all columns for a create). */
  data: Record<string, unknown>
  /** Queue order of the entry's first write (monotonic); pushes keep it as the final tie-breaker. Missing on entries queued before it existed. */
  seq?: number
  /** Bumped on every write, so a push result never removes an entry edited while in flight. */
  rev: number
  /** Identity of this queue entry, kept while edits coalesce into it: `rev` starts at 1 again for the next entry of the row. Missing on entries queued before it existed. */
  uid?: string
  /** A create that was posted at least once: the server may have it although no answer came. Set by the sync engine before the post. */
  sent?: boolean
  /** The user deleted this sent create before an answer came: when the resend is answered, the row is deleted on the server too. */
  deleteOnArrival?: boolean
  /** Set with `deleteOnArrival` and kept on the delete that follows: the target (outbox.ts `uniqueTarget`) a new create waits for until this entry is gone. */
  frees?: string
  /** The local row before the first edit (null = none), restored if the server refuses the change. */
  before?: SyncedRow | null
  /** Set when the server answered `conflict`; `row` is the server's row (null if it sent none). Held back from pushes. */
  conflict?: { row: SyncedRow | null }
  /** Set by 'Keep mine' on a conflict whose server row is deleted: the push asks the server to bring the row back (`restore`) before applying `data`. The server refuses with `restore_impossible` when it cannot. */
  restore?: boolean
  /** Outbox keys that must be gone (acknowledged) before this entry is pushed: the server applies one push in table order, so a change that needs another table's change first waits for the next round. Set by writers that know the dependency (split-drive Undo). */
  after?: string[]
  /** Set on a stay the user moved (`writeMoveStay`): sent as `move_days`, so the server moves its days too. */
  moveDays?: boolean
  /** Column values only true if every `after` entry is applied: when one is refused or dropped they are taken out of `data` and the local row, instead of holding the entry (split-drive Undo's stay nights and trip end date). */
  voidIfRefused?: Record<string, unknown>
  /** Set on a day whose `lodging_id` this entry clears so the lodging stays on consecutive days; the value is the day's position then. sync.ts pushes these first, farthest day first. */
  releasesLodging?: number
  /** A change of a row whose server version may move under it by our own earlier changes (a stop leaving a day clears its overnight stop, a deleted day closes up the positions): on `conflict` the push retries once against the server's version, but only when the server row differs from the row we based it on just in such columns (sync.ts onlyOurOwnChanges); anything else stays a conflict for the user. Set only by writers that know the change is theirs. */
  rebaseOnConflict?: boolean
  /** Consecutive pushes of this entry the server answered with a 4xx. Reset by a new edit. */
  failures?: number
  /** Set after repeated 4xx: held back from pushes (like a conflict) until the row is edited again. */
  quarantined?: boolean
  /** true: held because an entry it waits for (`after`) was refused or dropped; false: quarantined by its own 4xx answers. Missing on entries stored by older versions: those count as held when they have `after`. Dropped by a new edit that releases the entry. */
  heldByRefusal?: boolean
  /** A create or edit the server refused that holds something the user wrote: kept (with `quarantined`, so it is not pushed) until the user discards it or tries again. A refused create's local row is gone; a refused edit's row shows the old values. */
  refused?: { code: string }
}

/** An opt-in offline copy of a vault document: its metadata and decrypted bytes. Cleared on sign-out. */
export interface DocumentFile {
  id: string
  meta: {
    id: string
    kind: 'passport' | 'visa' | 'insurance' | 'id_card' | 'other'
    title: string
    expires_on: string | null
    trip_id: string | null
    content_type: string
    size: number
    created_at: string
  }
  data: ArrayBuffer
}

/** What is known about a stored ticket (the bytes live in `attachment_files`, so sizes are cheap to read). */
export interface AttachmentInfo {
  booking_id: string
  trip_id: string
  /** The booking's `version` when the file was downloaded; a newer booking version means refetch. */
  version: number
  type: string
  size: number
}

export interface AttachmentFile {
  booking_id: string
  /** Raw bytes; a Blob is rebuilt on read (Blobs in IndexedDB are unreliable on some iOS versions). */
  data: ArrayBuffer
}

export class RumboDb extends Dexie {
  trips!: EntityTable<SyncedRow, 'id'>
  days!: EntityTable<SyncedRow, 'id'>
  /** Who skips a day (rows are immutable: toggling creates or tombstones one). Scoped by `trip_id`. */
  day_absences!: EntityTable<SyncedRow, 'id'>
  stays!: EntityTable<SyncedRow, 'id'>
  /** Where nights are spent (hotel, hostel, campsite); days point at one via `lodging_id`. Scoped by `trip_id`. */
  lodgings!: EntityTable<SyncedRow, 'id'>
  stops!: EntityTable<SyncedRow, 'id'>
  places!: EntityTable<SyncedRow, 'id'>
  bookings!: EntityTable<SyncedRow, 'id'>
  route_legs!: EntityTable<SyncedRow, 'id'>
  expenses!: EntityTable<SyncedRow, 'id'>
  settlements!: EntityTable<SyncedRow, 'id'>
  checklist_items!: EntityTable<SyncedRow, 'id'>
  /** Saved places wishlist of a trip (place, note, category, position). Scoped by `trip_id`. */
  wishlist_items!: EntityTable<SyncedRow, 'id'>
  /** Per-day journal notes (text only; photos and tracks are online-only lists). Scoped by `day_id`. */
  journal_entries!: EntityTable<SyncedRow, 'id'>
  /** My private notes (trip, day or stop; the server only ever sends the signed-in user's own). Scoped by `trip_id`. */
  private_notes!: EntityTable<SyncedRow, 'id'>
  /** Live train/bus/ferry/flight status, written by the server only (pull-only, never in the outbox). */
  transport_status!: EntityTable<SyncedRow, 'id'>
  memberships!: EntityTable<Membership, 'trip_id'>
  outbox!: EntityTable<OutboxEntry, 'key'>
  meta!: EntityTable<{ key: string; value: unknown }, 'key'>
  document_files!: EntityTable<DocumentFile, 'id'>
  /** Trips marked "available offline": their booking tickets are kept on the device. */
  offline_trips!: EntityTable<{ trip_id: string }, 'trip_id'>
  attachments!: EntityTable<AttachmentInfo, 'booking_id'>
  attachment_files!: EntityTable<AttachmentFile, 'booking_id'>

  /** The user this tab syncs for, set when its sync engine starts (see `assertOwnData`). */
  owner?: string

  /**
   * The user whose data this tab has seen, for the time it syncs for nobody (the engine never started,
   * e.g. /auth/me failing): read when the database opens, or the first user stored afterwards.
   */
  seenUser?: string

  /**
   * The wipe id last seen, for work that must notice a wipe although it could not read the store when it
   * was queued. May lag behind the store: a difference proves a wipe, not when it happened.
   */
  seenWipe?: string

  constructor(name = 'rumbo') {
    super(name)
    this.on('ready', (vip) => this.noteUser(vip))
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
    this.version(2).stores({ document_files: 'id' })
    // Bookings never synced before: forget the cursor so the next pull brings the earlier ones too.
    this.version(3)
      .stores({ bookings: 'id, trip_id' })
      .upgrade((tx) => tx.table('meta').delete('cursor'))
    // Tickets for trips marked offline. Part of this database so `clearAll` wipes them with the rest.
    this.version(4).stores({
      offline_trips: 'trip_id',
      attachments: 'booking_id, trip_id',
      attachment_files: 'booking_id',
    })
    // Expenses never synced before: forget the cursor so the next pull brings the earlier ones too.
    this.version(5)
      .stores({ expenses: 'id, trip_id' })
      .upgrade((tx) => tx.table('meta').delete('cursor'))
    // Settlements never synced before: same, so earlier ones are pulled.
    this.version(6)
      .stores({ settlements: 'id, trip_id' })
      .upgrade((tx) => tx.table('meta').delete('cursor'))
    // Stays (and `days.stay_id`) never synced before: same, so earlier ones are pulled.
    this.version(7)
      .stores({ stays: 'id, trip_id' })
      .upgrade((tx) => tx.table('meta').delete('cursor'))
    // Transport status (pull-only) never synced before: same, so earlier ones are pulled.
    this.version(8)
      .stores({ transport_status: 'id, booking_id, trip_id' })
      .upgrade((tx) => tx.table('meta').delete('cursor'))
    // Packing list items never synced before: same, so earlier ones are pulled.
    this.version(9)
      .stores({ checklist_items: 'id, trip_id' })
      .upgrade((tx) => tx.table('meta').delete('cursor'))
    // Journal entries never synced before: same, so earlier ones are pulled.
    this.version(10)
      .stores({ journal_entries: 'id, day_id' })
      .upgrade((tx) => tx.table('meta').delete('cursor'))
    // Private notes never synced before: same, so earlier ones are pulled.
    this.version(11)
      .stores({ private_notes: 'id, trip_id' })
      .upgrade((tx) => tx.table('meta').delete('cursor'))
    // Day absences never synced before: same, so earlier ones are pulled.
    this.version(12)
      .stores({ day_absences: 'id, trip_id' })
      .upgrade((tx) => tx.table('meta').delete('cursor'))
    // Lodgings (and `days.lodging_id`) never synced before: same, so earlier ones are pulled.
    this.version(13)
      .stores({ lodgings: 'id, trip_id' })
      .upgrade((tx) => tx.table('meta').delete('cursor'))
    // `trips.currency` is new and the backfill leaves updated_at alone: same, so old trips are pulled again.
    this.version(14)
      .stores({})
      .upgrade((tx) => tx.table('meta').delete('cursor'))
    // Wishlist items never synced before: same, so earlier ones (and their places) are pulled.
    this.version(15)
      .stores({ wishlist_items: 'id, trip_id, [trip_id+position]' })
      .upgrade((tx) => tx.table('meta').delete('cursor'))
  }

  /** See `seenUser`. Runs once, before any other operation of this connection. */
  private async noteUser(vip: Dexie): Promise<void> {
    this.seenUser = (await vip.table<{ value: string }>('meta').get(USER_KEY))?.value
    this.seenWipe = (await vip.table<{ value: string }>('meta').get(WIPE_KEY))?.value
    // Both end with an error once the database is closed; nothing to do then.
    Dexie.ignoreTransaction(() =>
      liveQuery(() => this.getMeta<string>(USER_KEY)).subscribe({
        next: (id) => void (this.seenUser ??= id),
        error: () => undefined,
      }),
    )
    Dexie.ignoreTransaction(() =>
      liveQuery(() => this.getMeta<string>(WIPE_KEY)).subscribe({
        next: (id) => void (this.seenWipe = id),
        error: () => undefined,
      }),
    )
  }

  async getMeta<T>(key: string): Promise<T | undefined> {
    return (await this.meta.get(key))?.value as T | undefined
  }

  /** Drops the write quietly when it is user data and this tab's user no longer owns the store. */
  async setMeta(key: string, value: unknown): Promise<void> {
    if (DEVICE_META_KEYS.has(key)) {
      await this.meta.put({ key, value })
      if (key === USER_KEY) this.seenUser = value as string // this tab named the user itself
      return
    }
    await this.transaction('rw', this.meta, async () => {
      const stored = await this.getMeta<string>(USER_KEY)
      const mine = this.owner ?? this.seenUser
      if (mine === undefined || stored === mine) await this.meta.put({ key, value })
    })
  }

  /** Wipe everything (sign-out: another user may sign in on this device). */
  async clearAll(): Promise<void> {
    // Not crypto.randomUUID: that is missing on an insecure origin.
    const wipeId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
    await this.transaction('rw', this.tables, async () => {
      await Promise.all(this.tables.map((t) => t.clear()))
      await this.setMeta(WIPE_KEY, wipeId)
    })
    this.seenWipe = wipeId
    this.seenUser = undefined // this tab wiped, so it knows
  }
}

/** The app's database. */
export const db = new RumboDb()
