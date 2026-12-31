/**
 * A small in-memory stand-in for `/api/sync`: pull returns all rows, push applies trip, stay, day and
 * stop changes the way the backend does (contiguous positions, tombstones, version bumps) and
 * derives route legs between consecutive stops (30 minutes, 30 km each).
 */
import type { ApiMock } from './api'

type Row = Record<string, unknown> & { id: string; version: number }

export interface Change {
  table: 'trips' | 'stays' | 'lodgings' | 'days' | 'stops' | 'places' | 'bookings' | 'expenses' | 'settlements' | 'checklist_items' | 'wishlist_items' | 'journal_entries' | 'private_notes' | 'day_absences'
  id: string
  base_version: number | null
  deleted: boolean
  data: Record<string, unknown>
}

const NOW = '2026-11-09T10:00:00Z'

/** The server applies a batch in this table order (backend sync TABLES), not in request order. */
const TABLE_ORDER: Change['table'][] = [
  'trips', 'places', 'stays', 'lodgings', 'days', 'stops', 'bookings', 'expenses', 'settlements',
  'checklist_items', 'wishlist_items', 'journal_entries', 'private_notes', 'day_absences',
]

const LODGING_BOOKING_TYPES = ['accommodation', 'campsite']

/** A change the server refuses (status `rejected`, code `invalid`). */
class Rejected extends Error {}

export class FakeSyncServer {
  trips: Row[] = []
  stays: Row[] = []
  lodgings: Row[] = []
  days: Row[] = []
  stops: Row[] = []
  places: Row[] = []
  bookings: Row[] = []
  expenses: Row[] = []
  settlements: Row[] = []
  checklist_items: Row[] = []
  wishlist_items: Row[] = []
  journal_entries: Row[] = []
  private_notes: Row[] = []
  day_absences: Row[] = []
  legs: Row[] = []
  transportStatus: Row[] = []
  memberships: { trip_id: string; role: string }[] = []
  /** Every batch of changes the client pushed. */
  pushes: Change[][] = []

  constructor(seed: { trip: Record<string, unknown> & { id: string }; role?: string }) {
    this.trips.push({ version: 1, created_at: NOW, updated_at: NOW, deleted_at: null, ...seed.trip } as Row)
    this.memberships.push({ trip_id: seed.trip.id, role: seed.role ?? 'owner' })
  }

  addPlace(id: string, name: string, longitude: number, latitude: number, timezone = 'Europe/Lisbon') {
    this.places.push({
      id, version: 1, name, longitude, latitude, address: null, country_code: 'PT',
      timezone, category: null, created_at: NOW, updated_at: NOW, deleted_at: null,
    })
  }

  addBooking(id: string, trip_id: string, extra: Record<string, unknown> = {}) {
    this.bookings.push({
      id, version: 1, trip_id, stop_id: null, type: 'other', provider: null, confirmation_code: null,
      starts_at: null, ends_at: null, start_place_id: null, end_place_id: null, price_minor: null,
      currency: null, details: {}, has_attachment: false, source: 'manual', traveller_ids: [],
      created_at: NOW, updated_at: NOW, deleted_at: null, ...extra,
    })
  }

  addTransportStatus(id: string, booking_id: string, trip_id: string, extra: Record<string, unknown> = {}) {
    this.transportStatus.push({
      id, version: 1, booking_id, trip_id, carrier_code: null, service_number: null, service_date: '2027-07-13',
      status: 'on_time', scheduled_departure: null, scheduled_arrival: null, expected_departure: null, expected_arrival: null,
      departure_platform: null, arrival_platform: null, delay_minutes: null, provider: 'db', fetched_at: NOW,
      created_at: NOW, updated_at: NOW, deleted_at: null, ...extra,
    })
  }

  addDay(id: string, trip_id: string, position: number, stay_id: string | null = null, lodging_id: string | null = null) {
    this.days.push({
      id, version: 1, trip_id, position, title: null, notes: null, overnight_stop_id: null, stay_id, lodging_id,
      created_at: NOW, updated_at: NOW, deleted_at: null,
    })
  }

  addStay(id: string, trip_id: string, position: number, place_id: string, nights: number) {
    this.stays.push({
      id, version: 1, trip_id, position, place_id, nights, notes: null,
      created_at: NOW, updated_at: NOW, deleted_at: null,
    })
  }

  addLodging(id: string, trip_id: string, place_id: string, extra: Record<string, unknown> = {}) {
    this.lodgings.push({
      id, version: 1, trip_id, place_id, booking_id: null, notes: null,
      created_at: NOW, updated_at: NOW, deleted_at: null, ...extra,
    })
  }

  liveStays(tripId: string) {
    return this.stays
      .filter((s) => s.trip_id === tripId && !s.deleted_at)
      .sort((a, b) => (a.position as number) - (b.position as number))
  }

  addStop(id: string, day_id: string, position: number, place_id: string, extra: Record<string, unknown> = {}) {
    this.stops.push({
      id, version: 1, day_id, position, place_id, kind: 'sight', planned_arrival: null,
      planned_departure: null, duration_minutes: null, notes: null, source: 'manual',
      created_at: NOW, updated_at: NOW, deleted_at: null, ...extra,
    })
    this.deriveLegs()
  }

  liveStops(dayId: string) {
    return this.stops.filter((s) => s.day_id === dayId && !s.deleted_at).sort((a, b) => (a.position as number) - (b.position as number))
  }

  pull() {
    return {
      cursor: `c${this.pushes.length}`,
      memberships: this.memberships,
      trips: this.trips,
      stays: this.stays,
      lodgings: this.lodgings,
      days: this.days,
      stops: this.stops,
      places: this.places,
      bookings: this.bookings,
      expenses: this.expenses,
      settlements: this.settlements,
      checklist_items: this.checklist_items.map((r) => this.visibleChecklist(r)),
      wishlist_items: this.wishlist_items,
      journal_entries: this.journal_entries,
      private_notes: this.private_notes,
      day_absences: this.day_absences,
      route_legs: this.legs,
      transport_status: this.transportStatus,
    }
  }

  /** Another member's private item reaches the caller (u1) only as a blank tombstone. */
  private visibleChecklist(r: Row): Row {
    if (r.private_user_id == null || r.private_user_id === 'u1') return r
    return {
      id: r.id, version: r.version, trip_id: r.trip_id, created_at: r.created_at, updated_at: r.updated_at,
      deleted_at: NOW, title: '', category: null, quantity: null, assignee_user_id: null, private_user_id: null,
      private: false, checked_at: null, checked_by_user_id: null, position: r.position,
    } as Row
  }

  push(changes: Change[]) {
    this.pushes.push(changes)
    // Like the server: table order first, request order within a table; results in request order.
    const order = changes
      .map((c, i) => ({ c, i }))
      .sort((a, b) => TABLE_ORDER.indexOf(a.c.table) - TABLE_ORDER.indexOf(b.c.table) || a.i - b.i)
    const results: Record<string, unknown>[] = []
    // Like the server: a row still at a change's base version when the push starts only moved through
    // this push's own renumbering, which is no conflict; any other version difference is.
    const start = new Map<string, number>()
    for (const c of changes) {
      const r = this[c.table].find((x) => x.id === c.id)
      if (r) start.set(c.id, r.version)
    }
    // What this push's own changes moved on the way (the server's `bumped`): later changes of those rows are no conflict.
    const expected = new Map(start)
    const bumped: { table: string; id: string; before: number; after: number }[] = []
    const movable = () => TABLE_ORDER.flatMap((t) => this[t].map((r) => [t, r] as const))
    for (const { c, i } of order) {
      try {
        const current = this[c.table].find((x) => x.id === c.id)
        // Nothing to write (the row already is what the change asks for): applied, no bump, whatever the base version.
        if (current && !c.deleted && !current.deleted_at && Object.entries(c.data).every(([k, v]) => JSON.stringify(current[k] ?? null) === JSON.stringify(v ?? null))) {
          results[i] = { table: c.table, id: c.id, status: 'applied', row: current }
          continue
        }
        if (current && c.base_version != null && current.version !== c.base_version && !(start.get(c.id) === c.base_version && expected.get(c.id) === current.version)) {
          results[i] = { table: c.table, id: c.id, status: 'conflict', row: current }
          continue
        }
        const before = new Map(movable().map(([, r]) => [r.id, r.version]))
        results[i] = { table: c.table, id: c.id, status: 'applied', row: this.apply(c) }
        for (const [table, r] of movable()) {
          const old = before.get(r.id)
          if (r.id === c.id || old === undefined || old === r.version) continue
          bumped.push({ table, id: r.id, before: old, after: r.version })
          if (expected.get(r.id) === old) expected.set(r.id, r.version)
        }
      } catch (error) {
        if (!(error instanceof Rejected)) throw error
        results[i] = { table: c.table, id: c.id, status: 'rejected', code: 'invalid', message: error.message }
      }
    }
    this.deriveLegs()
    return { results, bumped }
  }

  /** A live accommodation or campsite booking of the trip, as the server requires for `booking_id`. */
  private requireLodgingBooking(tripId: unknown, bookingId: unknown) {
    const b = this.bookings.find((r) => r.id === bookingId)
    if (!b || b.trip_id !== tripId || b.deleted_at || !LODGING_BOOKING_TYPES.includes(b.type as string)) {
      throw new Rejected('booking_id must be an accommodation or campsite booking of this trip')
    }
  }

  /** A day's `lodging_id` through sync: a live lodging of the trip stays, a deleted one becomes null, else 422. */
  private resolveDayLodging(tripId: unknown, lodgingId: unknown): string | null {
    const l = this.lodgings.find((r) => r.id === lodgingId)
    if (!l || l.trip_id !== tripId) throw new Rejected('lodging_id must be a lodging of this trip')
    return l.deleted_at ? null : (l.id as string)
  }

  /** Soft-deletes each lodging that has no live day left. */
  private dropIfEmpty(...ids: unknown[]) {
    for (const id of new Set(ids)) {
      if (id == null) continue
      const l = this.lodgings.find((r) => r.id === id)
      if (l && !l.deleted_at && !this.days.some((d) => d.lodging_id === id && !d.deleted_at)) {
        l.deleted_at = NOW
        l.version += 1
      }
    }
  }

  /** Closes the positions up to 0..n-1; like the server's ORM write, every row that moves gets a new version. */
  private renumber(order: Row[], except?: Row) {
    order.forEach((r, i) => {
      if (r.position === i) return
      r.position = i
      if (r !== except) r.version += 1
    })
  }

  private resequence(dayId: string) {
    this.liveStops(dayId).forEach((s, i) => {
      if (s.position !== i) {
        s.position = i
        s.version += 1
      }
    })
  }

  private apply(c: Change): Row | null {
    const rows = this[c.table]
    let row = rows.find((r) => r.id === c.id)
    // Another member's private item does not exist for the caller (404).
    if (c.table === 'checklist_items' && row && row.private_user_id != null && row.private_user_id !== 'u1') return null
    if (c.deleted) {
      if (!row) return null
      row.deleted_at = NOW
      row.version += 1
      if (c.table === 'stops') this.resequence(row.day_id as string)
      if (c.table === 'stays') {
        // The server detaches the days of a deleted stay (stay_id null) and keeps the others contiguous.
        for (const d of this.days.filter((d) => d.stay_id === row!.id)) d.stay_id = null
        this.renumber(this.liveStays(row.trip_id as string))
      }
      if (c.table === 'lodgings') {
        // The server detaches the days of a deleted lodging (lodging_id null).
        for (const d of this.days.filter((d) => d.lodging_id === row!.id)) d.lodging_id = null
      }
      if (c.table === 'days') {
        this.renumber(this.liveDays(row.trip_id as string))
        for (const s of this.stops.filter((s) => s.day_id === row!.id)) s.deleted_at = NOW
        this.dropIfEmpty(row.lodging_id)
      }
      if (c.table === 'wishlist_items') {
        // The server closes the gap: the remaining live items are renumbered 0..n-1.
        this.wishlist_items
          .filter((r) => !r.deleted_at && r.trip_id === row!.trip_id)
          .sort((x, y) => (x.position as number) - (y.position as number))
          .forEach((r, i) => {
            if (r.position === i) return
            r.position = i
            r.version += 1
          })
      }
      if (c.table === 'bookings') {
        // The server clears `booking_id` on lodgings that point at a deleted booking.
        for (const l of this.lodgings.filter((l) => l.booking_id === row!.id)) l.booking_id = null
      }
      return row
    }
    if (!row) {
      const { position, ...data } = c.data
      if (c.table === 'lodgings' && data.booking_id != null) this.requireLodgingBooking(data.trip_id, data.booking_id)
      if (c.table === 'days' && data.lodging_id != null) data.lodging_id = this.resolveDayLodging(data.trip_id, data.lodging_id)
      row = { version: 1, created_at: NOW, updated_at: NOW, deleted_at: null, ...data, id: c.id, position: 0 } as Row
      if (c.table === 'bookings') {
        delete row.position
        row.source = 'manual'
        row.has_attachment = false
        row.traveller_ids = [...((row.traveller_ids as string[] | undefined) ?? [])].sort()
      }
      if (c.table === 'expenses') {
        // The server converts and splits; the fake treats every currency as 1:1 and splits equally.
        delete row.position
        const shares = (row.shares as { user_id: string; weight?: number }[]) ?? []
        row.fx_rate = '1'
        row.amount_trip_minor = row.amount_minor
        row.shares = shares.map((s) => ({
          user_id: s.user_id,
          share_minor: Math.round((row!.amount_minor as number) / Math.max(shares.length, 1)),
          weight: s.weight ?? null,
        }))
      }
      if (c.table === 'checklist_items') {
        // Like the server: inserts at min(position, live count) of its position space (shared items,
        // or the caller's private ones) and shifts the later rows; no position appends. The server
        // stamps the checker of a checked item.
        const priv = row.private === true
        const space = this.checklist_items
          .filter((r) => !r.deleted_at && (priv ? r.private_user_id === 'u1' : r.private_user_id == null))
          .sort((a, b) => (a.position as number) - (b.position as number))
        space.splice(position == null ? space.length : Math.min(Number(position), space.length), 0, row)
        space.forEach((r, i) => {
          if (r.position === i) return
          r.position = i
          if (r !== row) r.version += 1
        })
        row.checked_by_user_id = row.checked_at ? 'u1' : null
        // `private: true` makes it private to the caller, who is also its assignee.
        row.private_user_id = priv ? 'u1' : null
        if (priv) row.assignee_user_id = 'u1'
        row.private = priv
      }
      if (c.table === 'wishlist_items') {
        // Appends; the server stamps the caller as the one who added it.
        row.position = this.wishlist_items.filter((r) => !r.deleted_at).length
        row.added_by_user_id = 'u1'
      }
      if (c.table === 'day_absences' || c.table === 'lodgings') delete row.position
      if (c.table === 'journal_entries') {
        // The server stamps the caller as author.
        delete row.position
        row.author_user_id = 'u1'
      }
      if (c.table === 'private_notes') {
        // The server stamps the caller as author; the target ids are explicit (null when absent).
        delete row.position
        row.author_user_id = 'u1'
        row.day_id = row.day_id ?? null
        row.stop_id = row.stop_id ?? null
      }
      if (c.table === 'settlements') {
        delete row.position
        row.currency = 'EUR'
      }
      if (c.table === 'trips') {
        delete row.position
        this.memberships.push({ trip_id: c.id, role: 'owner' })
      }
      rows.push(row)
      if (c.table === 'stops' || c.table === 'days' || c.table === 'stays') {
        const siblings = c.table === 'stops'
          ? this.liveStops(row.day_id as string).filter((s) => s !== row)
          : c.table === 'stays'
            ? this.liveStays(row.trip_id as string).filter((s) => s !== row)
            : this.days.filter((d) => d.trip_id === row!.trip_id && !d.deleted_at && d !== row)
        siblings.sort((a, b) => (a.position as number) - (b.position as number))
        siblings.splice(Math.min(Number(position ?? siblings.length), siblings.length), 0, row)
        siblings.forEach((s, i) => {
          if (s.position !== i && s !== row) s.version += 1
          s.position = i
        })
      }
      return row
    }
    const { position, ...fields } = c.data
    if (c.table === 'lodgings' && fields.booking_id != null && fields.booking_id !== row.booking_id) {
      this.requireLodgingBooking(row.trip_id, fields.booking_id)
    }
    if (c.table === 'days' && fields.lodging_id != null) fields.lodging_id = this.resolveDayLodging(row.trip_id, fields.lodging_id)
    const oldLodging = row.lodging_id
    const oldChecklistOwner = row.private_user_id ?? null
    Object.assign(row, fields)
    if (c.table === 'days' && oldLodging != null && row.lodging_id !== oldLodging) this.dropIfEmpty(oldLodging)
    // The server converts the fuel price into the trip currency; the fake only handles the same currency.
    if (c.table === 'trips' && 'fuel_price' in fields) {
      const sameCurrency = row.fuel_price_currency === row.currency
      row.fuel_price_trip = fields.fuel_price && sameCurrency ? fields.fuel_price : null
      row.fuel_price_rate_date = null
    }
    if (c.table === 'checklist_items' && 'checked_at' in fields) row.checked_by_user_id = fields.checked_at ? 'u1' : null
    if (c.table === 'checklist_items' && 'private' in fields) {
      // Private: the caller owns and is assigned it; shared again keeps the assignee.
      row.private_user_id = fields.private ? 'u1' : null
      if (fields.private) row.assignee_user_id = 'u1'
    }
    if (c.table === 'checklist_items') row.private = row.private_user_id != null
    if (c.table === 'checklist_items' && (position !== undefined || (row.private_user_id ?? null) !== oldChecklistOwner)) {
      // Like the server: a move between the shared and my private position space closes the old one up
      // and appends to the new one; a position inserts there; each space stays 0..n-1.
      const space = (owner: unknown) =>
        this.checklist_items
          .filter((r) => !r.deleted_at && r !== row && (r.private_user_id ?? null) === owner && r.trip_id === row.trip_id)
          .sort((a, b) => (a.position as number) - (b.position as number))
      const renumber = (list: Row[]) =>
        list.forEach((r, i) => {
          if (r.position === i) return
          r.position = i
          if (r !== row) r.version += 1
        })
      if ((row.private_user_id ?? null) !== oldChecklistOwner) renumber(space(oldChecklistOwner))
      const order = space(row.private_user_id ?? null)
      order.splice(position === undefined ? order.length : Math.min(Number(position), order.length), 0, row)
      renumber(order)
    }
    if (position !== undefined && c.table === 'stops') {
      const order = this.liveStops(row.day_id as string).filter((s) => s !== row)
      order.splice(Math.min(Number(position), order.length), 0, row)
      order.forEach((s, i) => {
        if (s.position !== i) {
          s.position = i
          if (s !== row) s.version += 1
        }
      })
    }
    if (position !== undefined && c.table === 'wishlist_items') {
      // Like the server: the moved item lands at `position` and the others close up (0..n-1).
      const order = this.wishlist_items
        .filter((r) => !r.deleted_at && r !== row && r.trip_id === row.trip_id)
        .sort((a, b) => (a.position as number) - (b.position as number))
      order.splice(Math.min(Number(position), order.length), 0, row)
      order.forEach((r, i) => {
        if (r.position === i) return
        r.position = i
        if (r !== row) r.version += 1
      })
    }
    if (position !== undefined && c.table === 'stays') {
      const order = this.liveStays(row.trip_id as string).filter((s) => s !== row)
      order.splice(Math.min(Number(position), order.length), 0, row)
      this.renumber(order, row)
    }
    if (position !== undefined && c.table === 'days') {
      const order = this.liveDays(row.trip_id as string).filter((d) => d !== row)
      order.splice(Math.min(Number(position), order.length), 0, row)
      this.renumber(order, row)
    }
    row.version += 1
    return row
  }

  private liveDays(tripId: string) {
    return this.days
      .filter((d) => d.trip_id === tripId && !d.deleted_at)
      .sort((a, b) => (a.position as number) - (b.position as number))
  }

  /** One leg per consecutive pair of live stops; legs of pairs that no longer exist become tombstones. */
  private deriveLegs() {
    const live = this.days
      .filter((d) => !d.deleted_at)
      .sort((a, b) => (a.position as number) - (b.position as number))
      .flatMap((d) => this.liveStops(d.id))
    const wanted = new Map<string, [Row, Row]>()
    for (let i = 1; i < live.length; i++) wanted.set(`leg-${live[i - 1].id}-${live[i].id}`, [live[i - 1], live[i]])
    for (const leg of this.legs) {
      if (!wanted.has(leg.id) && !leg.deleted_at) {
        leg.deleted_at = NOW
        leg.version += 1
      }
    }
    for (const [id, [from, to]] of wanted) {
      const existing = this.legs.find((l) => l.id === id)
      if (existing) {
        if (existing.deleted_at) {
          existing.deleted_at = null
          existing.version += 1
        }
        continue
      }
      const a = this.places.find((p) => p.id === from.place_id)!
      const b = this.places.find((p) => p.id === to.place_id)!
      this.legs.push({
        id, version: 1, trip_id: this.trips[0].id, from_stop_id: from.id, to_stop_id: to.id,
        mode: 'drive', distance_m: 30000, duration_s: 1800,
        geometry: [[a.longitude, a.latitude], [b.longitude, b.latitude]],
        toll_countries: [], low_emission_zones: null, computed_at: NOW, created_at: NOW, updated_at: NOW, deleted_at: null,
      } as Row)
    }
  }
}

/** Routes GET and POST /api/sync to `server`. */
export function serveSync(api: ApiMock, server: FakeSyncServer) {
  // The day view and Today read the members (for the participants row); by default the trip has one.
  // A spec that needs more registers its own members mock after this call.
  for (const trip of server.trips) {
    api.mock('GET', `/api/trips/${trip.id}/members`, {
      body: [{ user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: server.memberships[0]?.role ?? 'owner' }],
    })
  }
  api.mock('GET', '/api/sync', { respond: () => server.pull() })
  api.mock('POST', '/api/sync', {
    respond: (request) => server.push((request.postDataJSON() as { changes: Change[] }).changes),
  })
}
