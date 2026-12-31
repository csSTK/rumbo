import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const deleteTripTiles = vi.hoisted(() => vi.fn(async (_id: string) => undefined))
vi.mock('../../features/map/offlineTiles', () => ({ deleteTripTiles }))
const purgeTripPhotoThumbs = vi.hoisted(() => vi.fn(async (_id: string) => undefined))
vi.mock('./photoThumbs', () => ({ purgeTripPhotoThumbs }))

import { RumboDb, SYNC_TABLES, type OutboxEntry } from './db'
import { enqueueChange, forgottenKey, isHeldDeletion, undoRefusedGroupKey, undoRefusedKey } from './outbox'
import {
  readDays,
  readLodgings,
  readStays,
  readTrip,
  writeCreateStay,
  writeCreateTripWithDestination,
  writeDeleteDay,
  writeDeleteStay,
  writeMoveDay,
  writeMoveStay,
  writeSetDayTitle,
  writeSetStayNights,
} from '../../features/trips/local'
import { createSyncEngine, type SyncEngine } from './sync'
import { readSplitHold, readSplitUndoState, splitHoldKey, writeSplitDrive, writeUndoSplitDrive } from '../../features/trips/day/splitDrive'
import { onUnauthorized } from '../api/unauthorized'
import { addSyncErrors, clearSyncErrors, getSyncErrors, getSyncBlocked, setSyncBlocked } from './syncState'

const T1 = '00000000-0000-4000-8000-000000000001'
const D1 = '00000000-0000-4000-8000-0000000000d1'
const NOW = '2026-11-09T10:00:00Z'

function tripRow(over: Record<string, unknown> = {}) {
  return {
    id: T1,
    version: 1,
    created_at: NOW,
    updated_at: NOW,
    deleted_at: null,
    title: 'Coast',
    ...over,
  }
}
function pullBody(over: Record<string, unknown> = {}) {
  return {
    cursor: '2026-11-09T10:00:00Z',
    memberships: [{ trip_id: T1, role: 'owner' }],
    trips: [],
    days: [],
    stops: [],
    places: [],
    route_legs: [],
    ...over,
  }
}

let db: RumboDb
let engine: SyncEngine
let fetchMock: ReturnType<typeof vi.fn>
let n = 0

interface Handlers {
  get?: () => Response | Promise<Response>
  post?: (body: { changes: Record<string, unknown>[] }) => Response | Promise<Response>
}
function route(handlers: Handlers) {
  fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      return Promise.resolve(handlers.post!(JSON.parse(init.body as string)))
    }
    return Promise.resolve(handlers.get ? handlers.get() : Response.json(pullBody()))
  })
}

beforeEach(() => {
  n += 1
  db = new RumboDb(`test-${n}`)
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  engine = createSyncEngine(db)
  clearSyncErrors()
  setSyncBlocked(false)
})
afterEach(async () => {
  engine.stop()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  await db.delete()
})

describe('pull', () => {
  it('stores rows, memberships and the cursor, and sends the cursor encoded next time', async () => {
    route({ get: () => Response.json(pullBody({ trips: [tripRow()] })) })
    await engine.syncNow()
    expect((await db.trips.get(T1))?.title).toBe('Coast')
    expect(await db.memberships.toArray()).toEqual([{ trip_id: T1, role: 'owner' }])
    expect(fetchMock.mock.calls[0][0]).toBe('/api/sync')
    await engine.syncNow()
    expect(fetchMock.mock.calls[1][0]).toBe('/api/sync?since=2026-11-09T10%3A00%3A00Z')
  })

  it('drops a row of every synced table with a trip I lost access to', async () => {
    const OTHER = '00000000-0000-4000-8000-000000000009'
    const ids = new Map<string, string>()
    await db.trips.put(tripRow())
    await db.trips.put(tripRow({ id: OTHER }))
    await db.days.put({ id: D1, version: 1, trip_id: T1 })
    for (const table of SYNC_TABLES) {
      if (table === 'trips' || table === 'places') continue
      const scope = table === 'stops' || table === 'journal_entries' ? { day_id: D1 } : { trip_id: T1 }
      const id = `row-${table}`
      ids.set(table, id)
      await db.table(table).put({ id, version: 1, ...scope })
      await db.outbox.put({ key: `${table}:${id}`, table, id, base_version: 1, deleted: false, data: {}, rev: 1, quarantined: true })
    }
    await db.table('days').put({ id: 'd-other', version: 1, trip_id: OTHER })
    route({ get: () => Response.json(pullBody({ memberships: [{ trip_id: OTHER, role: 'owner' }] })) })

    await engine.syncNow()

    expect(await db.trips.get(T1)).toBeUndefined()
    for (const [table, id] of ids) {
      expect(await db.table(table).get(id), `${table} row`).toBeUndefined()
      expect(await db.outbox.get(`${table}:${id}`), `${table} outbox`).toBeUndefined()
    }
    expect(await db.trips.get(OTHER)).toBeDefined()
    expect(await db.table('days').get('d-other')).toBeDefined()
  })

  it('asks for trips newly in memberships in full', async () => {
    route({ get: () => Response.json(pullBody({ trips: [tripRow()] })) })
    await engine.syncNow()
    const T2 = '00000000-0000-4000-8000-000000000002'
    route({
      get: () =>
        Response.json(
          pullBody({
            memberships: [
              { trip_id: T1, role: 'owner' },
              { trip_id: T2, role: 'viewer' },
            ],
          }),
        ),
    })
    await engine.syncNow()
    const second = fetchMock.mock.calls.at(-1)![0] as string
    expect(second).toContain(`full_trips=${T2}`)
    expect(second).not.toContain(`full_trips=${T1}`)
  })

  it('never lets an older version overwrite a newer one', async () => {
    await db.trips.put(tripRow({ version: 3, title: 'New' }) as never)
    await db.memberships.put({ trip_id: T1, role: 'owner' })
    route({ get: () => Response.json(pullBody({ trips: [tripRow({ version: 2, title: 'Old' })] })) })
    await engine.syncNow()
    expect((await db.trips.get(T1))?.title).toBe('New')
  })

  it('drops local trips and children that are no longer in memberships', async () => {
    await db.trips.put(tripRow() as never)
    await db.days.put({ id: D1, trip_id: T1, version: 1 } as never)
    await db.stops.put({ id: 's1', day_id: D1, version: 1 } as never)
    await db.route_legs.put({ id: 'l1', trip_id: T1, version: 1 } as never)
    route({ get: () => Response.json(pullBody({ memberships: [] })) })
    await engine.syncNow()
    expect(await db.trips.count()).toBe(0)
    expect(await db.days.count()).toBe(0)
    expect(await db.stops.count()).toBe(0)
    expect(await db.route_legs.count()).toBe(0)
  })

  it('stores pulled bookings and drops them with their trip', async () => {
    const booking = { id: 'b1', trip_id: T1, version: 1, deleted_at: null, type: 'train' }
    route({ get: () => Response.json(pullBody({ trips: [tripRow()], bookings: [booking] })) })
    await engine.syncNow()
    expect(await db.bookings.get('b1')).toMatchObject({ type: 'train' })
    route({ get: () => Response.json(pullBody({ memberships: [] })) })
    await engine.syncNow()
    expect(await db.bookings.count()).toBe(0)
  })

  it('stores pulled transport status, never queues it, and drops it with its trip', async () => {
    const status = { id: 'ts1', booking_id: 'b1', trip_id: T1, version: 1, deleted_at: null, status: 'delayed', delay_minutes: 12 }
    route({ get: () => Response.json(pullBody({ trips: [tripRow()], transport_status: [status] })) })
    await engine.syncNow()
    expect(await db.transport_status.get('ts1')).toMatchObject({ status: 'delayed', delay_minutes: 12 })
    expect((await db.transport_status.where('booking_id').equals('b1').toArray()).length).toBe(1)
    expect(await db.outbox.count()).toBe(0)
    route({ get: () => Response.json(pullBody({ memberships: [] })) })
    await engine.syncNow()
    expect(await db.transport_status.count()).toBe(0)
  })

  it('stores pulled expenses and drops them with their trip', async () => {
    const expense = { id: 'x1', trip_id: T1, version: 1, deleted_at: null, amount_minor: 500, shares: [] }
    route({ get: () => Response.json(pullBody({ trips: [tripRow()], expenses: [expense] })) })
    await engine.syncNow()
    expect(await db.expenses.get('x1')).toMatchObject({ amount_minor: 500 })
    route({ get: () => Response.json(pullBody({ memberships: [], trips: [] })) })
    await engine.syncNow()
    expect(await db.expenses.count()).toBe(0)
  })

  it('stores pulled settlements and drops them with their trip', async () => {
    const settlement = { id: 's1', trip_id: T1, version: 1, deleted_at: null, amount_minor: 450 }
    route({ get: () => Response.json(pullBody({ trips: [tripRow()], settlements: [settlement] })) })
    await engine.syncNow()
    expect(await db.settlements.get('s1')).toMatchObject({ amount_minor: 450 })
    route({ get: () => Response.json(pullBody({ memberships: [], trips: [] })) })
    await engine.syncNow()
    expect(await db.settlements.count()).toBe(0)
  })

  it('stores pulled checklist items, pushes a pending create of an unsynced trip and drops them with their trip', async () => {
    const item = { id: 'c1', trip_id: T1, version: 1, deleted_at: null, title: 'Sunscreen', position: 0 }
    route({ get: () => Response.json(pullBody({ trips: [tripRow()], checklist_items: [item] })) })
    await engine.syncNow()
    expect(await db.checklist_items.get('c1')).toMatchObject({ title: 'Sunscreen' })
    route({ get: () => Response.json(pullBody({ memberships: [], trips: [] })) })
    await engine.syncNow()
    expect(await db.checklist_items.count()).toBe(0)
  })

  it('pulls wishlist items with their place, pushes a local create and drops them with their trip', async () => {
    const place = { id: 'p1', version: 1, deleted_at: null, name: 'Cafe', longitude: 1, latitude: 2, country_code: 'ES' }
    const item = { id: 'w1', trip_id: T1, place_id: 'p1', version: 1, deleted_at: null, note: 'try', position: 0 }
    route({ get: () => Response.json(pullBody({ trips: [tripRow()], places: [place], wishlist_items: [item] })) })
    await engine.syncNow()
    expect(await db.wishlist_items.get('w1')).toMatchObject({ note: 'try' })
    expect(await db.places.get('p1')).toMatchObject({ name: 'Cafe' })

    await enqueueChange(db, 'wishlist_items', 'w2', { trip_id: T1, place_id: 'p1', note: null, category: null })
    const pushed: { table: string; id: string }[] = []
    route({
      get: () => Response.json(pullBody({ trips: [tripRow()] })),
      post: (body) => {
        pushed.push(...body.changes.map((c) => ({ table: c.table as string, id: c.id as string })))
        return Response.json({
          results: body.changes.map((c) => ({ table: c.table, id: c.id, status: 'applied', row: { id: c.id, version: 1, deleted_at: null, ...(c.data as object) } })),
        })
      },
    })
    await engine.syncNow()
    expect(pushed).toEqual([{ table: 'wishlist_items', id: 'w2' }])
    expect(await db.outbox.count()).toBe(0)
    expect(await db.wishlist_items.get('w2')).toMatchObject({ version: 1, place_id: 'p1' })

    route({ get: () => Response.json(pullBody({ memberships: [], trips: [] })) })
    await engine.syncNow()
    expect(await db.wishlist_items.count()).toBe(0)
  })

  it('keeps a pending wishlist create of an unsynced trip (its trip is not in memberships yet)', async () => {
    await db.trips.put(tripRow() as never)
    await enqueueChange(db, 'wishlist_items', 'w3', { trip_id: T1, place_id: 'p1' })
    await db.outbox.update('wishlist_items:w3', { quarantined: true })
    route({ get: () => Response.json(pullBody({ memberships: [], trips: [] })) })
    await engine.syncNow()
    expect(await db.wishlist_items.get('w3')).toBeDefined()
  })

  it('stores pulled journal entries, round-trips a local entry and drops entries with their trip', async () => {
    const day = { id: D1, trip_id: T1, version: 1, deleted_at: null, position: 0 }
    const entry = { id: 'j1', day_id: D1, version: 1, deleted_at: null, author_user_id: 'u1', text: 'Sunny' }
    route({ get: () => Response.json(pullBody({ trips: [tripRow()], days: [day], journal_entries: [entry] })) })
    await engine.syncNow()
    expect(await db.journal_entries.get('j1')).toMatchObject({ text: 'Sunny' })

    // A local entry is queued, pushed after the days, and replaced by the server row (author set).
    const { writeCreateEntry } = await import('../../features/journal/local')
    const id = (await writeCreateEntry(db, D1, ' Evening walk ', 'u1'))!
    let pushed: Record<string, unknown>[] = []
    route({
      get: () => Response.json(pullBody({ trips: [tripRow()], days: [day] })),
      post: (body) => {
        pushed = body.changes
        return Response.json({
          results: body.changes.map((c) => ({
            table: c.table, id: c.id, status: 'applied',
            row: { id: c.id, version: 1, deleted_at: null, day_id: D1, author_user_id: 'u1', text: 'Evening walk' },
          })),
        })
      },
    })
    await engine.syncNow()
    expect(pushed.map((c) => c.table)).toEqual(['journal_entries'])
    expect(pushed[0].data).toEqual({ day_id: D1, text: 'Evening walk' })
    expect(await db.outbox.count()).toBe(0)
    expect(await db.journal_entries.get(id)).toMatchObject({ version: 1, author_user_id: 'u1' })

    route({ get: () => Response.json(pullBody({ memberships: [], trips: [] })) })
    await engine.syncNow()
    expect(await db.journal_entries.count()).toBe(0)
  })

  it('stores pulled private notes, pushes a local note and drops notes with their trip', async () => {
    const note = { id: 'n1', trip_id: T1, day_id: null, stop_id: null, version: 1, deleted_at: null, author_user_id: 'u1', text: 'Mine' }
    route({ get: () => Response.json(pullBody({ trips: [tripRow()], private_notes: [note] })) })
    await engine.syncNow()
    expect(await db.private_notes.get('n1')).toMatchObject({ text: 'Mine' })

    const { writeSaveNote } = await import('../../features/notes/local')
    const id = (await writeSaveNote(db, T1, { kind: 'day', id: D1 }, ' Evening '))!
    let pushed: Record<string, unknown>[] = []
    route({
      get: () => Response.json(pullBody({ trips: [tripRow()] })),
      post: (body) => {
        pushed = body.changes
        return Response.json({
          results: body.changes.map((c) => ({
            table: c.table, id: c.id, status: 'applied',
            row: { id: c.id, version: 1, deleted_at: null, trip_id: T1, day_id: D1, stop_id: null, author_user_id: 'u1', text: 'Evening' },
          })),
        })
      },
    })
    await engine.syncNow()
    expect(pushed.map((c) => c.table)).toEqual(['private_notes'])
    expect(pushed[0].data).toEqual({ trip_id: T1, day_id: D1, text: 'Evening' })
    expect(await db.outbox.count()).toBe(0)
    expect(await db.private_notes.get(id)).toMatchObject({ version: 1, author_user_id: 'u1' })

    route({ get: () => Response.json(pullBody({ memberships: [], trips: [] })) })
    await engine.syncNow()
    expect(await db.private_notes.count()).toBe(0)
  })

  it('keeps the trip of a pending private note create', async () => {
    await db.trips.put(tripRow({ id: T1 }) as never)
    await enqueueChange(db, 'private_notes', 'n2', { trip_id: T1, text: 'Offline' })
    route({ get: () => Response.json(pullBody({ memberships: [] })), post: () => new Response('down', { status: 503 }) })
    await engine.syncNow()
    expect(await db.trips.get(T1)).toBeTruthy()
    expect(await db.outbox.get('private_notes:n2')).toBeTruthy()
  })

  it('stores pulled day absences, pushes a local one after the days and drops them with their trip', async () => {
    const day = { id: D1, trip_id: T1, version: 1, deleted_at: null, position: 0 }
    const absence = { id: 'x1', trip_id: T1, day_id: D1, user_id: 'u1', version: 1, deleted_at: null }
    route({ get: () => Response.json(pullBody({ trips: [tripRow()], days: [day], day_absences: [absence] })) })
    await engine.syncNow()
    expect(await db.day_absences.get('x1')).toMatchObject({ user_id: 'u1' })

    await enqueueChange(db, 'day_absences', 'x2', { trip_id: T1, day_id: D1, user_id: 'u2' })
    let pushed: Record<string, unknown>[] = []
    route({
      get: () => Response.json(pullBody({ trips: [tripRow()], days: [day] })),
      post: (body) => {
        pushed = body.changes
        return Response.json({
          results: body.changes.map((c) => ({
            table: c.table, id: c.id, status: 'applied',
            row: { id: c.id, version: 1, deleted_at: null, trip_id: T1, day_id: D1, user_id: 'u2' },
          })),
        })
      },
    })
    await engine.syncNow()
    expect(pushed.map((c) => c.table)).toEqual(['day_absences'])
    expect(await db.outbox.count()).toBe(0)

    await db.setMeta(`members:${T1}`, [])
    await db.setMeta(`invite-links:${T1}`, [])
    route({ get: () => Response.json(pullBody({ memberships: [], trips: [] })) })
    await engine.syncNow()
    expect(await db.day_absences.count()).toBe(0)
    expect(await db.getMeta(`members:${T1}`)).toBeUndefined()
    expect(await db.getMeta(`invite-links:${T1}`)).toBeUndefined()
  })

  it('keeps the trip of a pending journal entry create whose day is unsynced', async () => {
    await db.trips.put(tripRow({ id: T1 }) as never)
    await db.days.put({ id: D1, version: 1, trip_id: T1, deleted_at: null } as never)
    await enqueueChange(db, 'journal_entries', 'j2', { day_id: D1, text: 'Offline note' })
    route({ get: () => Response.json(pullBody({ memberships: [] })), post: () => new Response('down', { status: 503 }) })
    await engine.syncNow()
    expect(await db.trips.get(T1)).toBeTruthy()
    expect(await db.outbox.get('journal_entries:j2')).toBeTruthy()
  })

  it('stay order round trip: creates at non-append positions and a move push the final local positions', async () => {
    await db.trips.put(tripRow() as never)
    await db.memberships.put({ trip_id: T1, role: 'owner' })
    await db.setMeta('cursor', 'c')
    await db.places.put({ id: 'p1', version: 1, name: 'X', longitude: 0, latitude: 0, country_code: 'PT', deleted_at: null })
    await db.stays.bulkPut(
      ['S0', 'S1'].map((id, i) => ({ id, version: 1, trip_id: T1, place_id: 'p1', position: i, nights: 1, notes: null, deleted_at: null })),
    )
    await db.days.bulkPut(
      ['S0', 'S1'].map((id, i) => ({ id: `d${id}`, version: 1, trip_id: T1, position: i, stay_id: id, title: null, notes: null, overnight_stop_id: null, deleted_at: null })),
    )
    const server = fakeServer([{ id: 'dS0', stay: 'S0' }, { id: 'dS1', stay: 'S1' }])
    server.stays.push({ id: 'S0', version: 1 }, { id: 'S1', version: 1 })
    const place = { id: 'p1', name: 'X', longitude: 0, latitude: 0, address: null, country_code: 'PT', timezone: null, category: null }
    await writeCreateStay(db, T1, place, 1, 1)
    await writeCreateStay(db, T1, place, 2, 0)
    await writeCreateStay(db, T1, place, 1, 0)
    await writeMoveStay(db, 'S1', 0)
    route({
      get: () => Response.json(pullBody({ memberships: [{ trip_id: T1, role: 'owner' }] })),
      post: (body) => server.post(body),
    })
    await engine.syncNow()
    const local = (await readStays(db, T1)).map((s) => s.id)
    expect(local).toHaveLength(5)
    expect(server.stays.map((s) => s.id)).toEqual(local)
    expect(server.days.map((d) => d.id)).toEqual((await readDays(db, T1)).map((d) => d.id))
    expect(await db.outbox.count()).toBe(0)
  })

  it('stores pulled stays and day stay_ids, and drops stays with their trip', async () => {
    const stay = { id: 'y1', trip_id: T1, place_id: 'p1', position: 0, nights: 2, notes: null, version: 1, deleted_at: null }
    const dayRow = { id: D1, trip_id: T1, position: 0, stay_id: 'y1', version: 1, deleted_at: null }
    route({ get: () => Response.json(pullBody({ trips: [tripRow()], stays: [stay], days: [dayRow] })) })
    await engine.syncNow()
    expect(await db.stays.get('y1')).toMatchObject({ nights: 2 })
    expect(await db.days.get(D1)).toMatchObject({ stay_id: 'y1' })
    route({ get: () => Response.json(pullBody({ memberships: [], trips: [] })) })
    await engine.syncNow()
    expect(await db.stays.count()).toBe(0)
  })

  it('keeps a trip whose only pending create is a stay', async () => {
    await db.trips.put(tripRow() as never)
    await enqueueChange(db, 'stays', 'y1', { trip_id: T1, place_id: 'p1', position: 0, nights: 1 })
    route({ get: () => Response.json(pullBody({ memberships: [] })), post: () => new Response('down', { status: 503 }) })
    // The pull runs first (no membership for the trip yet); the pending stay create keeps it.
    await engine.syncNow()
    expect(await db.trips.get(T1)).toBeDefined()
  })

  /**
   * A server that applies changes like the backend: insert-and-shift positions, deletes close gaps,
   * every applied change bumps the row version, a stale base_version is a conflict, and a stay
   * delete detaches its live days (bumping their version).
   */
  function fakeServer(initial: { id: string; stay: string | null }[], initialStays: string[] = []) {
    const days = initial.map((d) => ({ ...d, version: 1 }))
    const stays = initialStays.map((id) => ({ id, version: 1 }))
    const conflicts: string[] = []
    type Ent = { id: string; version: number; stay?: string | null }
    const place = (list: Ent[], cur: Ent, data: Record<string, unknown>, at: number) => {
      const pos = typeof data.position === 'number' ? Math.min(data.position, list.length) : at >= 0 ? at : list.length
      list.splice(pos, 0, cur)
    }
    const row = (c: Record<string, unknown>, e: Ent) => ({ id: c.id, trip_id: T1, place_id: 'p1', ...(c.data as object), version: e.version, deleted_at: c.deleted ? NOW : null })
    return {
      days,
      stays,
      conflicts,
      post: (body: { changes: Record<string, unknown>[] }) => {
        // Like the backend: a row still at the version a change is based on when the push starts only
        // moved through this push's own renumbering and detaching, which is not a conflict.
        const start = new Map([...stays, ...days].map((e) => [e.id, e.version]))
        const bumped: { table: string; id: string; before: number; after: number }[] = []
        const results = body.changes.map((c) => {
          const data = c.data as Record<string, unknown>
          if (c.table !== 'stays' && c.table !== 'days') {
            return { table: c.table, id: c.id, status: 'applied', row: row(c, { id: c.id as string, version: 2 }) }
          }
          const list: Ent[] = c.table === 'stays' ? stays : days
          const at = list.findIndex((d) => d.id === c.id)
          if (at >= 0 && c.base_version !== null && list[at].version !== c.base_version && start.get(c.id as string) !== c.base_version) {
            conflicts.push(`${c.table}:${c.id}`)
            return { table: c.table, id: c.id, status: 'conflict', row: row(c, list[at]) }
          }
          const before = new Map(list.map((e, i) => [e.id, i]))
          const cur = at >= 0 ? list.splice(at, 1)[0] : { id: c.id as string, version: 0, stay: null }
          cur.version += 1
          // Renumbering the siblings bumps their version.
          const renumber = () =>
            list.forEach((e, i) => {
              if (e === cur || before.get(e.id) === i) return
              bumped.push({ table: c.table as string, id: e.id, before: e.version, after: e.version + 1 })
              e.version += 1
            })
          if (c.deleted) {
            renumber()
            if (c.table === 'stays') {
              for (const d of days) if (d.stay === c.id) { d.stay = null; d.version += 1 }
            }
            return { table: c.table, id: c.id, status: 'applied', row: row(c, cur) }
          }
          if (c.table === 'days' && 'stay_id' in data) cur.stay = data.stay_id as string | null
          place(list, cur, data, at)
          renumber()
          return { table: c.table, id: c.id, status: 'applied', row: row(c, cur) }
        })
        return Response.json({ results, bumped })
      },
    }
  }

  async function seedTwoStays() {
    const ids = ['a1', 'a2', 'b1', 'b2']
    await db.trips.put(tripRow({ start_date: '2026-12-01', end_date: '2026-12-04' }) as never)
    await db.memberships.put({ trip_id: T1, role: 'owner' })
    await db.setMeta('cursor', 'c')
    await db.places.put({ id: 'p1', version: 1, name: 'X', longitude: 0, latitude: 0, country_code: 'PT', deleted_at: null })
    await db.stays.bulkPut(
      ['A', 'B'].map((id, i) => ({ id, version: 1, trip_id: T1, place_id: 'p1', position: i, nights: 2, notes: null, deleted_at: null })),
    )
    await db.days.bulkPut(
      ids.map((id, i) => ({ id, version: 1, trip_id: T1, position: i, stay_id: i < 2 ? 'A' : 'B', title: null, notes: null, overnight_stop_id: null, deleted_at: null })),
    )
    const server = fakeServer(ids.map((id, i) => ({ id, stay: i < 2 ? 'A' : 'B' })), ['A', 'B'])
    route({
      get: () => Response.json(pullBody({ memberships: [{ trip_id: T1, role: 'owner' }] })),
      post: (body) => server.post(body),
    })
    return server
  }

  it('deleting a synced stay with its days pushes the day deletes first: no conflicts, nothing left', async () => {
    const server = await seedTwoStays()
    await writeDeleteStay(db, 'A', true)
    await engine.syncNow()
    expect(server.conflicts).toEqual([])
    expect(server.stays.map((s) => s.id)).toEqual(['B'])
    expect(server.days.map((d) => d.id)).toEqual(['b1', 'b2'])
    expect(await db.outbox.count()).toBe(0)
  })

  // The fake server carries the same rule as the backend (own renumbering is no conflict): this guards the
  // client's batch; the proof against the real service is backend/tests/sync/test_sync_own_renumber_replay.py
  // and test_sync_stays.py.
  it('deleting the first or the last of two stays with its days: no conflicts, neither stay nor days left', async () => {
    for (const [stay, gone] of [['A', ['a1', 'a2']], ['B', ['b1', 'b2']]] as [string, string[]][]) {
      const server = await seedTwoStays()
      await writeDeleteStay(db, stay, true)
      await engine.syncNow()
      expect(server.conflicts).toEqual([])
      expect(server.stays.map((s) => s.id)).toEqual(stay === 'A' ? ['B'] : ['A'])
      expect(server.days.map((d) => d.id)).not.toEqual(expect.arrayContaining(gone))
      expect(await db.outbox.count()).toBe(0)
      await db.outbox.clear()
    }
  })

  it('a change queued while a move is in flight moves onto the version the move gave its neighbour', async () => {
    const server = await seedTwoStays()
    let first = true
    route({
      get: () => Response.json(pullBody({ memberships: [{ trip_id: T1, role: 'owner' }] })),
      post: async (body) => {
        if (first) {
          first = false
          // The user renames the next day while the move is on its way: its base is still version 1.
          await writeSetDayTitle(db, 'a2', 'Walk')
        }
        return server.post(body)
      },
    })
    await writeMoveDay(db, 'a1', 3)
    await engine.syncNow()
    await engine.syncNow() // the rename queued meanwhile goes out next
    expect(server.conflicts).toEqual([])
    expect(await db.outbox.count()).toBe(0)
  })

  it('an edit made after the move was answered, before the next pull, is based on the neighbour\'s new version', async () => {
    const server = await seedTwoStays()
    await writeMoveDay(db, 'a1', 3)
    await engine.syncNow()
    await writeSetDayTitle(db, 'a2', 'Walk')
    await engine.syncNow()
    expect(server.conflicts).toEqual([])
    expect(await db.outbox.count()).toBe(0)
  })

  describe('rows the server says it moved (bumped) keep a foreign edit visible', () => {
    /** a2 has a change that is held back from the push; b1 is pushed and the answer says the push moved a2 from version 1 to 2. */
    async function pushWithBump(held: Partial<OutboxEntry>) {
      await seedTwoStays()
      await writeSetDayTitle(db, 'a2', 'Walk')
      await db.outbox.update('days:a2', held)
      await writeSetDayTitle(db, 'b1', 'Other')
      route({
        get: () => Response.json(pullBody({ memberships: [{ trip_id: T1, role: 'owner' }] })),
        post: (body) =>
          Response.json({
            results: body.changes.map((c) => ({
              table: c.table,
              id: c.id,
              status: 'applied',
              row: { id: c.id, trip_id: T1, version: 2, position: 0, title: 'Other', stay_id: null, notes: null, overnight_stop_id: null, created_at: NOW, updated_at: NOW, deleted_at: null },
            })),
            bumped: [{ table: 'days', id: 'a2', before: 1, after: 2 }],
          }),
      })
      await engine.syncNow()
    }

    it('moves a held change on the old version and the stored row along (control)', async () => {
      await pushWithBump({ quarantined: true })
      expect((await db.outbox.get('days:a2'))?.base_version).toBe(2)
      expect((await db.days.get('a2'))?.version).toBe(2)
    })

    it('does not move a change that is based on another version', async () => {
      await pushWithBump({ quarantined: true, base_version: 5 })
      expect((await db.outbox.get('days:a2'))?.base_version).toBe(5)
    })

    it('does not move a change that is in conflict', async () => {
      await pushWithBump({ conflict: { row: null } })
      expect((await db.outbox.get('days:a2'))?.base_version).toBe(1)
    })

    it('does not change a stored row that is at another version', async () => {
      await seedTwoStays()
      await db.days.update('a2', { version: 4 })
      await writeSetDayTitle(db, 'a2', 'Walk')
      await db.outbox.update('days:a2', { quarantined: true })
      await writeSetDayTitle(db, 'b1', 'Other')
      route({
        get: () => Response.json(pullBody({ memberships: [{ trip_id: T1, role: 'owner' }] })),
        post: (body) =>
          Response.json({
            results: body.changes.map((c) => ({ table: c.table, id: c.id, status: 'applied', row: { id: c.id, trip_id: T1, version: 2, position: 0, title: 'Other', stay_id: null, notes: null, overnight_stop_id: null, created_at: NOW, updated_at: NOW, deleted_at: null } })),
            bumped: [{ table: 'days', id: 'a2', before: 1, after: 2 }],
          }),
      })
      await engine.syncNow()
      expect((await db.days.get('a2'))?.version).toBe(4)
    })
  })

  it('deleting a synced stay without its days detaches them: no conflicts, days kept with stay_id null', async () => {
    const server = await seedTwoStays()
    await writeDeleteStay(db, 'A', false)
    await engine.syncNow()
    expect(server.conflicts).toEqual([])
    expect(server.days.map((d) => [d.id, d.stay])).toEqual([['a1', null], ['a2', null], ['b1', 'B'], ['b2', 'B']])
    expect((await readDays(db, T1)).map((d) => d.stay_id)).toEqual([null, null, 'B', 'B'])
    expect(await db.outbox.count()).toBe(0)
  })

  it('shrinking nights and deleting the stay in one batch does not conflict', async () => {
    const server = await seedTwoStays()
    await writeSetStayNights(db, 'A', 1)
    await writeDeleteStay(db, 'A', false)
    await engine.syncNow()
    expect(server.conflicts).toEqual([])
    expect(server.days.map((d) => [d.id, d.stay])).toEqual([['a1', null], ['b1', 'B'], ['b2', 'B']])
    expect(await db.outbox.count()).toBe(0)
  })

  it('adding a stay offline fills the stay-less days and syncs without conflict', async () => {
    const server = await seedTwoStays()
    const place = { id: 'p2', name: 'Y', longitude: 1, latitude: 1, address: null, country_code: 'PT', timezone: null, category: null }
    for (const [i, id] of ['c1', 'c2'].entries()) {
      await db.days.put({ id, version: 1, trip_id: T1, position: 4 + i, stay_id: null, title: null, notes: null, overnight_stop_id: null, deleted_at: null } as never)
      server.days.push({ id, stay: null, version: 1 })
    }
    await db.trips.update(T1, { end_date: '2026-12-06' })
    const created = await writeCreateStay(db, T1, place, 3)
    expect((await readDays(db, T1)).map((d) => d.stay_id)).toEqual(['A', 'A', 'B', 'B', created, created, created])
    route({
      get: () => Response.json(pullBody({ memberships: [{ trip_id: T1, role: 'owner' }] })),
      post: (body) => server.post(body),
    })
    await engine.syncNow()
    expect(server.conflicts).toEqual([])
    expect(server.stays.map((s) => s.id)).toEqual(['A', 'B', created])
    expect(server.days.map((d) => d.stay)).toEqual(['A', 'A', 'B', 'B', created, created, created])
    expect(await db.outbox.count()).toBe(0)
  })

  it('offline stay edits round trip: pushes stays before days, deletes first, days ascending; server order equals local order', async () => {
    const server = await seedTwoStays()
    const place = { id: 'p2', name: 'Y', longitude: 1, latitude: 1, address: null, country_code: 'PT', timezone: null, category: null }
    await writeSetStayNights(db, 'A', 4)
    await writeMoveStay(db, 'B', 0)
    const created = await writeCreateStay(db, T1, place, 2, 1)
    await writeSetStayNights(db, 'B', 1)
    await writeDeleteStay(db, 'A', true)
    void created
    let order: string[] = []
    let pushedDays: { deleted: boolean; position?: number }[] = []
    const perPush: number[][] = []
    route({
      get: () => Response.json(pullBody({ memberships: [{ trip_id: T1, role: 'owner' }] })),
      post: (body) => {
        perPush.push(body.changes.filter((c) => c.table === 'days' && !c.deleted && typeof (c.data as { position?: number }).position === 'number').map((c) => (c.data as { position: number }).position))
        // Day moves wait for their stay's push, so the engine sends more than one push: judge them in sequence.
        order.push(...body.changes.map((c) => `${c.table}${c.deleted ? '-' : ''}`))
        pushedDays.push(...body.changes.filter((c) => c.table === 'days').map((c) => ({ deleted: c.deleted as boolean, position: (c.data as { position?: number }).position })))
        return server.post(body)
      },
    })
    await engine.syncNow()
    expect(order.indexOf('stays')).toBeLessThan(order.indexOf('days'))
    expect(order.indexOf('stays-')).toBeGreaterThan(order.lastIndexOf('days-'))
    const dayChanges = pushedDays
    const firstLive = dayChanges.findIndex((c) => !c.deleted)
    expect(dayChanges.slice(0, firstLive).every((c) => c.deleted)).toBe(true)
    expect(dayChanges.slice(firstLive).some((c) => c.deleted)).toBe(false)
    for (const positions of perPush) expect(positions).toEqual([...positions].sort((x, y) => x - y))
    const local = (await readDays(db, T1)).map((d) => d.id)
    expect(server.days.map((d) => d.id)).toEqual(local)
    expect(await db.outbox.count()).toBe(0)
    expect((await readStays(db, T1)).map((s) => s.position)).toEqual([0, 1])
  })

  it('a refused stay move holds the day moves behind it: no day is pushed without its stay', async () => {
    await seedTwoStays()
    await writeMoveStay(db, 'B', 0)
    const posted: string[] = []
    route({
      get: () => Response.json(pullBody({ memberships: [{ trip_id: T1, role: 'owner' }] })),
      post: (body) => {
        posted.push(...body.changes.map((c) => `${c.table}:${c.id}`))
        return Response.json({
          results: body.changes.map((c) => ({ table: c.table, id: c.id, status: 'rejected', code: 'forbidden' })),
        })
      },
    })
    await engine.syncNow()
    expect(posted.filter((k) => k.startsWith('days:'))).toEqual([])
    const days = (await db.outbox.toArray()).filter((e) => e.table === 'days')
    expect(days.length).toBeGreaterThan(0)
    expect(days.every((e) => e.quarantined)).toBe(true)
  })

  /** Applies every change and records the pushes, one list per request. */
  function recordPushes() {
    const pushes: Record<string, unknown>[][] = []
    route({
      get: () => Response.json(pullBody({ memberships: [{ trip_id: T1, role: 'owner' }] })),
      post: (body) => {
        pushes.push(body.changes)
        return Response.json({
          results: body.changes.map((c) => ({
            table: c.table,
            id: c.id,
            status: 'applied',
            row: { id: c.id, trip_id: T1, ...(c.data as object), version: 2, deleted_at: c.deleted ? NOW : null },
          })),
        })
      },
    })
    return pushes
  }

  it('only the moved stay carries move_days; its renumbered sibling and the day positions follow it', async () => {
    await seedTwoStays()
    await writeMoveStay(db, 'B', 0)
    // A later edit merges into the same entry and keeps the mark; the local row never holds it.
    await enqueueChange(db, 'stays', 'B', { notes: 'x' })
    expect(await db.stays.get('B')).not.toHaveProperty('move_days')
    const pushes = recordPushes()
    await engine.syncNow()
    expect(pushes[0].map((c) => [c.id, c.data])).toEqual([['B', { position: 0, notes: 'x', move_days: true }]])
    expect(pushes[1].map((c) => c.id)).toEqual(['A', 'b1', 'b2', 'a1', 'a2'])
    expect(pushes[1][0].data).toEqual({ position: 1 })
    expect(await db.outbox.count()).toBe(0)
  })

  it('moving one stay and then the other holds neither behind the other', async () => {
    await seedTwoStays()
    await writeMoveStay(db, 'B', 0)
    await writeMoveStay(db, 'A', 0)
    const pushes = recordPushes()
    await engine.syncNow()
    expect(pushes[0].map((c) => [c.id, c.data])).toEqual([
      ['A', { position: 0, move_days: true }],
      ['B', { position: 1, move_days: true }],
    ])
    expect(await db.outbox.count()).toBe(0)
  })

  it('a stay the server never saw is not sent with move_days', async () => {
    await seedTwoStays()
    const place = { id: 'p2', name: 'Y', longitude: 1, latitude: 1, address: null, country_code: 'PT', timezone: null, category: null }
    const created = await writeCreateStay(db, T1, place, 1)
    await writeMoveStay(db, created, 0)
    const pushes = recordPushes()
    await engine.syncNow()
    expect(pushes.flat().find((c) => c.id === created)!.data).not.toHaveProperty('move_days')
  })

  it('a stop on a new stay day is never sent before that day, also after reordering the stays', async () => {
    await seedTwoStays()
    const place = { id: 'p2', name: 'Y', longitude: 1, latitude: 1, address: null, country_code: 'PT', timezone: null, category: null }
    const created = await writeCreateStay(db, T1, place, 1)
    const day = (await readDays(db, T1)).find((d) => d.stay_id === created)!
    await enqueueChange(db, 'stops', 's1', { day_id: day.id, place_id: 'p2', kind: 'sight', position: 0 })
    await writeMoveStay(db, 'A', 2)
    expect((await db.outbox.get(`days:${day.id}`))?.after).toBeUndefined()
    const pushes = recordPushes()
    await engine.syncNow()
    const sentIn = (id: string) => pushes.findIndex((p) => p.some((c) => c.id === id))
    expect(sentIn(day.id)).toBeGreaterThanOrEqual(0)
    expect(sentIn('s1')).toBeGreaterThanOrEqual(sentIn(day.id))
  })

  it('deletes several days of a stay farthest first, so one delete does not move the next', async () => {
    await seedTwoStays()
    await writeDeleteStay(db, 'A', true)
    const pushes = recordPushes()
    await engine.syncNow()
    expect(pushes.flat().filter((c) => c.table === 'days' && c.deleted).map((c) => c.id)).toEqual(['a2', 'a1'])
  })

  it('keep theirs on a conflicted stay move drops the waiting positions and restores the old order', async () => {
    await seedTwoStays()
    await writeMoveStay(db, 'B', 0)
    await enqueueChange(db, 'days', 'a1', { title: 'Beach' })
    const posted: string[] = []
    route({
      get: () => Response.json(pullBody({ memberships: [{ trip_id: T1, role: 'owner' }] })),
      post: (body) => {
        posted.push(...body.changes.map((c) => `${c.table}:${c.id}`))
        return Response.json({
          results: body.changes.map((c) =>
            c.id === 'B'
              ? { table: c.table, id: c.id, status: 'conflict', row: { id: 'B', version: 2, trip_id: T1, place_id: 'p1', position: 1, nights: 2, notes: 'theirs', deleted_at: null } }
              : { table: c.table, id: c.id, status: 'applied', row: { id: c.id, version: 2, trip_id: T1, ...(c.data as object), deleted_at: null } },
          ),
        })
      },
    })
    await engine.syncNow()
    expect(posted).toEqual(['stays:B'])
    const offline = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await engine.resolveConflict('stays:B', 'theirs')
    expect((await readDays(db, T1)).map((d) => [d.id, d.position])).toEqual([['a1', 0], ['a2', 1], ['b1', 2], ['b2', 3]])
    expect((await readStays(db, T1)).map((s) => [s.id, s.position])).toEqual([['A', 0], ['B', 1]])
    // Only the other edit of that day is left, without the position.
    const left = await db.outbox.toArray()
    expect(left.map((e) => [e.key, e.data, e.quarantined, e.after])).toEqual([['days:a1', { title: 'Beach' }, undefined, undefined]])
    offline.mockRestore()
    await engine.syncNow()
    expect(await db.outbox.count()).toBe(0)
  })

  /** Moves stay B offline, makes `edit`, pushes (B conflicts) and takes 'theirs' offline. */
  async function moveBThenTheirs(edit: () => Promise<void>) {
    const server = await seedTwoStays()
    await writeMoveStay(db, 'B', 0)
    await edit()
    route({
      get: () => Response.json(pullBody({ memberships: [{ trip_id: T1, role: 'owner' }] })),
      post: (body) => {
        const theirs = { id: 'B', version: 2, trip_id: T1, place_id: 'p1', position: 1, nights: 2, notes: 'theirs', deleted_at: null }
        const moved = body.changes.filter((c) => c.id === 'B')
        const rest = body.changes.filter((c) => c.id !== 'B')
        return server.post({ changes: rest }).json().then(({ results, ...answer }) =>
          Response.json({ ...answer, results: body.changes.map((c) => (moved.includes(c) ? { table: c.table, id: c.id, status: 'conflict', row: theirs } : results[rest.indexOf(c)])) }),
        )
      },
    })
    await engine.syncNow()
    expect((await db.outbox.get('stays:B'))?.conflict).toBeDefined()
    const offline = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await engine.resolveConflict('stays:B', 'theirs')
    offline.mockRestore()
    return server
  }

  it.each([false, true])('keep theirs on a stay move keeps the queued delete of a sibling stay (with its days: %s)', async (deleteDays) => {
    const server = await moveBThenTheirs(() => writeDeleteStay(db, 'A', deleteDays))
    expect(await db.outbox.get('stays:A')).toMatchObject({ deleted: true, data: {}, after: undefined })
    await engine.syncNow()
    expect(server.stays.map((s) => s.id)).toEqual(['B'])
    expect(server.days.map((d) => [d.id, d.stay])).toEqual(
      deleteDays ? [['b1', 'B'], ['b2', 'B']] : [['a1', null], ['a2', null], ['b1', 'B'], ['b2', 'B']],
    )
    expect((await db.stays.get('A'))?.deleted_at).toBeTruthy()
    expect(await db.outbox.count()).toBe(0)
  })

  it('keep theirs on a stay move keeps the delete of a day of another stay', async () => {
    const server = await moveBThenTheirs(() => writeDeleteDay(db, 'a1'))
    await engine.syncNow()
    expect(server.days.map((d) => d.id).sort()).toEqual(['a2', 'b1', 'b2'])
    expect((await readDays(db, T1)).map((d) => d.id)).toEqual(['a2', 'b1', 'b2'])
    expect(await db.outbox.count()).toBe(0)
  })

  it('keep theirs on a stay move leaves a day of that stay deleted offline either gone on both sides or back on both', async () => {
    const server = await moveBThenTheirs(() => writeDeleteDay(db, 'b1'))
    await engine.syncNow()
    expect((await readDays(db, T1)).map((d) => d.id).sort()).toEqual(server.days.map((d) => d.id).sort())
    expect(await db.outbox.count()).toBe(0)
  })

  it('pushes a settlement create after the expenses', async () => {
    await enqueueChange(db, 'trips', T1, { title: 'Coast' })
    await enqueueChange(db, 'settlements', 's1', { trip_id: T1, amount_minor: 450 })
    await enqueueChange(db, 'expenses', 'x1', { trip_id: T1, amount_minor: 500 })
    let pushed: string[] = []
    route({
      get: () => Response.json(pullBody({ memberships: [] })),
      post: (body) => {
        pushed = body.changes.map((c) => c.table as string)
        return Response.json({ results: body.changes.map((c) => ({ table: c.table, id: c.id, status: 'applied', row: { id: c.id, version: 1, deleted_at: null, trip_id: T1 } })) })
      },
    })
    await engine.syncNow()
    expect(pushed).toEqual(['trips', 'expenses', 'settlements'])
  })

  it('pushes an expense create after its trip and the bookings', async () => {
    await enqueueChange(db, 'trips', T1, { title: 'Coast' })
    await enqueueChange(db, 'expenses', 'x1', { trip_id: T1, amount_minor: 500 })
    await enqueueChange(db, 'bookings', 'b1', { trip_id: T1, type: 'train' })
    let pushed: string[] = []
    route({
      get: () => Response.json(pullBody({ memberships: [] })),
      post: (body) => {
        pushed = body.changes.map((c) => c.table as string)
        return Response.json({ results: body.changes.map((c) => ({ table: c.table, id: c.id, status: 'applied', row: { id: c.id, version: 1, deleted_at: null, trip_id: T1 } })) })
      },
    })
    await engine.syncNow()
    expect(pushed).toEqual(['trips', 'bookings', 'expenses'])
  })

  it('pushes a booking create after its trip and stops', async () => {
    await db.trips.put(tripRow() as never)
    await db.memberships.put({ trip_id: T1, role: 'owner' })
    await enqueueChange(db, 'bookings', 'b1', { trip_id: T1, type: 'train' })
    await enqueueChange(db, 'stops', 's1', { day_id: D1, place_id: 'p1', position: 0 })
    let tables: unknown[] = []
    route({
      post: (body) => {
        tables = body.changes.map((c) => c.table)
        return Response.json({ results: body.changes.map((c) => ({ table: c.table, id: c.id, status: 'applied', row: { id: c.id, version: 1, ...(c.data as object) } })) })
      },
    })
    await engine.syncNow()
    expect(tables).toEqual(['stops', 'bookings'])
  })

  it('does not overwrite a row that has a pending local edit', async () => {
    await db.trips.put(tripRow() as never)
    await db.memberships.put({ trip_id: T1, role: 'owner' })
    await enqueueChange(db, 'trips', T1, { title: 'Mine' })
    route({
      get: () => Response.json(pullBody({ trips: [tripRow({ version: 2, title: 'Theirs' })] })),
      post: () => new Response('x', { status: 503 }),
    })
    await engine.syncNow()
    expect((await db.trips.get(T1))?.title).toBe('Mine')
  })
})

describe('outbox', () => {
  it('coalesces edits to one row and keeps the first base_version', async () => {
    await db.trips.put(tripRow({ version: 4 }) as never)
    await enqueueChange(db, 'trips', T1, { title: 'A' })
    await enqueueChange(db, 'trips', T1, { title: 'B', travel_style: 'road' })
    const entries = await db.outbox.toArray()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      table: 'trips',
      id: T1,
      base_version: 4,
      deleted: false,
      data: { title: 'B', travel_style: 'road' },
    })
    expect((await db.trips.get(T1))?.title).toBe('B')
  })

  it('drops a never-pushed create that is deleted again', async () => {
    await enqueueChange(db, 'trips', T1, { title: 'x' })
    await enqueueChange(db, 'trips', T1, {}, { deleted: true })
    expect(await db.outbox.count()).toBe(0)
    expect(await db.trips.count()).toBe(0)
  })
})

describe('push', () => {
  it('pushes edits made offline once online, then removes them from the outbox', async () => {
    await db.trips.put(tripRow() as never)
    await db.memberships.put({ trip_id: T1, role: 'owner' })
    await enqueueChange(db, 'trips', T1, { title: 'Offline edit' })
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    await expect(engine.syncNow()).resolves.toBe('retry')
    expect(await db.outbox.count()).toBe(1)

    const bodies: { changes: Record<string, unknown>[] }[] = []
    route({
      post: (body) => {
        bodies.push(body)
        return Response.json({
          results: [
            {
              table: 'trips',
              id: T1,
              status: 'applied',
              row: tripRow({ version: 2, title: 'Offline edit' }),
            },
          ],
        })
      },
    })
    await engine.syncNow()
    expect(bodies[0].changes).toEqual([
      { table: 'trips', id: T1, base_version: 1, deleted: false, data: { title: 'Offline edit' } },
    ])
    expect(await db.outbox.count()).toBe(0)
    expect((await db.trips.get(T1))?.version).toBe(2)
  })

  it('retries with backoff and again on the online event', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await db.trips.put(tripRow() as never)
    await enqueueChange(db, 'trips', T1, { title: 'x' })
    fetchMock.mockRejectedValue(new TypeError('offline'))
    const settle = () => new Promise((r) => setImmediate(r))
    engine.start()
    await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBe(1))
    await vi.advanceTimersByTimeAsync(1100)
    await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBe(2))
    await vi.advanceTimersByTimeAsync(1100) // the next delay is 2 s, not yet due
    for (let i = 0; i < 20; i += 1) await settle()
    expect(fetchMock.mock.calls.length).toBe(2)
    window.dispatchEvent(new Event('online'))
    await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBe(3))
  })

  it('treats a 5xx as retry and keeps the entry', async () => {
    await db.trips.put(tripRow() as never)
    await enqueueChange(db, 'trips', T1, { title: 'x' })
    route({ post: () => new Response('boom', { status: 503 }) })
    await expect(engine.syncNow()).resolves.toBe('retry')
    expect(await db.outbox.count()).toBe(1)
  })

  it('drops rejected rows from the outbox and surfaces an error', async () => {
    await db.trips.put(tripRow() as never)
    await enqueueChange(db, 'trips', T1, { start_date: '2027-01-01' })
    route({
      post: () =>
        Response.json({
          results: [{ table: 'trips', id: T1, status: 'rejected', code: 'forbidden' }],
        }),
    })
    await engine.syncNow()
    expect(await db.outbox.count()).toBe(0)
    expect(getSyncErrors()).toHaveLength(1)
    expect(getSyncErrors()[0]).toMatchObject({ table: 'trips', id: T1, code: 'forbidden' })
  })

  it('drops a rejected booking expense, surfaces its code and refetches the trip so the server expense arrives', async () => {
    const E1 = '00000000-0000-4000-8000-0000000000e1'
    const E2 = '00000000-0000-4000-8000-0000000000e2'
    const B1 = '00000000-0000-4000-8000-0000000000b1'
    const serverExpense = { id: E2, version: 1, trip_id: T1, booking_id: B1, created_at: NOW, updated_at: NOW, deleted_at: null }
    await db.setMeta('cursor', '2026-11-09T10:00:00Z')
    await db.trips.put(tripRow() as never)
    await enqueueChange(db, 'expenses', E1, { trip_id: T1, booking_id: B1, title: 'Hotel' })
    route({
      post: () =>
        Response.json({ results: [{ table: 'expenses', id: E1, status: 'rejected', code: 'booking_expense_exists' }] }),
      get: () =>
        Response.json(
          pullBody({ expenses: [serverExpense] }),
        ),
    })
    await engine.syncNow()
    expect(await db.outbox.count()).toBe(0)
    expect(await db.expenses.get(E1)).toBeUndefined()
    expect(await db.expenses.get(E2)).toBeDefined()
    expect(getSyncErrors()[0]).toMatchObject({ table: 'expenses', id: E1, code: 'booking_expense_exists' })
    // The dropped expense's booking and trip travel with the error, nothing else of it.
    expect(getSyncErrors()[0]).toEqual({ table: 'expenses', id: E1, code: 'booking_expense_exists', bookingId: B1, tripId: T1 })
    const urls = fetchMock.mock.calls.map((c) => String(c[0]))
    expect(urls.some((u) => u.includes(`full_trips=${T1}`))).toBe(true)
  })

  describe('quarantine', () => {
    const T2 = '00000000-0000-4000-8000-000000000002'
    function badPost(body: { changes: Record<string, unknown>[] }) {
      if (body.changes.some((c) => c.id === T1)) return new Response('bad', { status: 422 })
      return Response.json({
        results: body.changes.map((c) => ({ table: c.table, id: c.id, status: 'applied', row: tripRow({ id: c.id, version: 2 }) })),
      })
    }
    async function seed() {
      await db.trips.bulkPut([tripRow(), tripRow({ id: T2 })] as never)
      await enqueueChange(db, 'trips', T1, { title: 'bad' })
      await enqueueChange(db, 'trips', T2, { title: 'good' })
    }

    it('keeps syncing the other entries while one fails with 422', async () => {
      await seed()
      route({ post: badPost })
      await expect(engine.syncNow()).resolves.toBe('retry')
      const left = await db.outbox.toArray()
      expect(left.map((e) => e.id)).toEqual([T1])
      expect(left[0].failures).toBe(1)
    })

    it('quarantines the entry after 3 failures, shows an error and syncs on', async () => {
      await seed()
      route({ post: badPost })
      await engine.syncNow()
      await engine.syncNow()
      await expect(engine.syncNow()).resolves.toBe('ok')
      const entry = await db.outbox.get(`trips:${T1}`)
      expect(entry?.quarantined).toBe(true)
      const posts = fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').length
      await expect(engine.syncNow()).resolves.toBe('ok')
      expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').length).toBe(posts)
    })

    it('still pulls on the first run in which an entry fails', async () => {
      await seed()
      route({ post: badPost })
      await expect(engine.syncNow()).resolves.toBe('retry')
      const gets = fetchMock.mock.calls.filter((c) => (c[1]?.method ?? 'GET') === 'GET' && String(c[0]).startsWith('/api/sync'))
      expect(gets.length).toBeGreaterThanOrEqual(1)
    })

    describe('dependents', () => {
      const S1 = '00000000-0000-4000-8000-0000000000a1'
      async function seedDay() {
        await db.trips.put(tripRow() as never)
        await enqueueChange(db, 'days', D1, { trip_id: T1, date: '2026-12-01', position: 0 })
        await enqueueChange(db, 'stops', S1, { day_id: D1, name: 'Stop', position: 0 })
      }
      const dayBad = (body: { changes: Record<string, unknown>[] }) => {
        if (body.changes.some((c) => c.id === D1 || c.id === S1)) {
          // The stop would fail too if it were pushed on its own.
          return new Response('bad', { status: 422 })
        }
        return Response.json({ results: [] })
      }

      it('holds a stop on a quarantined day instead of pushing and quarantining it separately', async () => {
        await seedDay()
        route({ post: dayBad })
        for (let i = 0; i < 3; i += 1) await engine.syncNow()
        expect((await db.outbox.get(`days:${D1}`))?.quarantined).toBe(true)
        const stop = await db.outbox.get(`stops:${S1}`)
        expect(stop?.quarantined).toBeUndefined()
        const stopPosts = fetchMock.mock.calls.filter(
          (c) => c[1]?.method === 'POST' && (JSON.parse(c[1].body as string).changes as { id: string }[]).length === 1 && JSON.parse(c[1].body as string).changes[0].id === S1,
        )
        const before = stopPosts.length
        await engine.syncNow()
        const after = fetchMock.mock.calls.filter(
          (c) => c[1]?.method === 'POST' && JSON.parse(c[1].body as string).changes.length === 1 && JSON.parse(c[1].body as string).changes[0].id === S1,
        ).length
        expect(after).toBe(before) // no further pushes of the held stop
        expect((await db.outbox.get(`stops:${S1}`))?.failures ?? 0).toBeLessThan(3)
      })

      it('does not hold a new stop on a day whose quarantined entry is only an edit', async () => {
        await db.trips.put(tripRow() as never)
        await db.days.put({ id: D1, version: 2, deleted_at: null, trip_id: T1, date: '2026-12-01' } as never)
        await enqueueChange(db, 'days', D1, { date: '2026-12-05' })
        await db.outbox.update(`days:${D1}`, { quarantined: true })
        await enqueueChange(db, 'stops', S1, { day_id: D1, name: 'Stop', position: 0 })
        const pushed: string[] = []
        route({
          post: (body) => {
            pushed.push(...body.changes.map((c) => c.id as string))
            return Response.json({
              results: body.changes.map((c) => ({ table: c.table, id: c.id, status: 'applied', row: { id: c.id, version: 1, deleted_at: null, ...(c.data as object) } })),
            })
          },
        })
        await engine.syncNow()
        expect(pushed).toEqual([S1])
      })

      it('pushes the held stop again once the day is edited', async () => {
        await seedDay()
        route({ post: dayBad })
        for (let i = 0; i < 3; i += 1) await engine.syncNow()
        await enqueueChange(db, 'days', D1, { date: '2026-12-02' })
        const pushed: string[] = []
        route({
          post: (body) => {
            pushed.push(...body.changes.map((c) => c.id as string))
            return Response.json({
              results: body.changes.map((c) => ({ table: c.table, id: c.id, status: 'applied', row: { id: c.id, version: 1, deleted_at: null, ...(c.data as object) } })),
            })
          },
        })
        await engine.syncNow()
        expect(pushed).toEqual(expect.arrayContaining([D1, S1]))
      })
    })

    it('a new edit releases a quarantined entry', async () => {
      await seed()
      route({ post: badPost })
      for (let i = 0; i < 3; i += 1) await engine.syncNow()
      await enqueueChange(db, 'trips', T1, { title: 'fixed' })
      const entry = await db.outbox.get(`trips:${T1}`)
      expect(entry?.quarantined).toBeUndefined()
      expect(entry?.failures).toBeUndefined()
    })

    it('a 401 still stops the engine', async () => {
      await seed()
      route({ post: () => new Response('no', { status: 401 }) })
      await expect(engine.syncNow()).resolves.toBe('stopped')
      expect((await db.outbox.toArray()).every((e) => !e.failures)).toBe(true)
    })
  })

  it('re-sends a lost overnight_stop_id as a follow-up update', async () => {
    await enqueueChange(db, 'days', D1, { trip_id: T1, position: 0, overnight_stop_id: 's1' })
    const bodies: { changes: Record<string, unknown>[] }[] = []
    route({
      post: (body) => {
        bodies.push(body)
        const row = {
          id: D1,
          version: bodies.length,
          trip_id: T1,
          position: 0,
          overnight_stop_id: bodies.length > 1 ? 's1' : null,
        }
        return Response.json({ results: [{ table: 'days', id: D1, status: 'applied', row }] })
      },
    })
    await engine.syncNow()
    expect(bodies).toHaveLength(2)
    expect(bodies[1].changes[0]).toMatchObject({
      table: 'days',
      base_version: 1,
      data: { overnight_stop_id: 's1' },
    })
    expect(await db.outbox.count()).toBe(0)
    expect((await db.days.get(D1))?.overnight_stop_id).toBe('s1')
  })

  describe('a day overnight stop that is created in the same push', () => {
    const NEW = 'new-stop'
    const day = (over: Record<string, unknown> = {}) => ({
      id: D1, version: 3, trip_id: T1, position: 0, stay_id: null, title: null, notes: null, overnight_stop_id: null, deleted_at: null, ...over,
    })

    it('is sent in a second push, after the stop exists', async () => {
      await db.days.put(day() as never)
      await enqueueChange(db, 'stops', NEW, { day_id: D1, place_id: 'p1', position: 0, kind: 'sight' })
      await enqueueChange(db, 'days', D1, { title: 'Back', overnight_stop_id: NEW })
      const bodies: { changes: Record<string, unknown>[] }[] = []
      route({
        post: (body) => {
          bodies.push(body)
          const results = body.changes.map((c) => ({
            table: c.table,
            id: c.id,
            status: 'applied',
            row: c.table === 'days' ? day({ version: 4 + bodies.length - 1, title: 'Back', overnight_stop_id: bodies.length > 1 ? NEW : null }) : { id: c.id, version: 1, day_id: D1, position: 0 },
          }))
          return Response.json({ results })
        },
      })
      await engine.syncNow()
      expect(bodies).toHaveLength(2)
      const dayFirst = bodies[0].changes.find((c) => c.table === 'days')!
      expect(dayFirst.data).toEqual({ title: 'Back' })
      expect(bodies[0].changes.some((c) => c.table === 'stops')).toBe(true)
      expect(bodies[1].changes).toEqual([
        expect.objectContaining({ table: 'days', id: D1, base_version: 4, data: { overnight_stop_id: NEW } }),
      ])
      expect(await db.outbox.count()).toBe(0)
      expect((await db.days.get(D1))?.overnight_stop_id).toBe(NEW)
    })

    it('holds back a day entry that only sets the overnight stop and still runs the next round', async () => {
      await db.days.put(day() as never)
      await enqueueChange(db, 'stops', NEW, { day_id: D1, place_id: 'p1', position: 0, kind: 'sight' })
      await enqueueChange(db, 'days', D1, { overnight_stop_id: NEW })
      const bodies: { changes: Record<string, unknown>[] }[] = []
      route({
        post: (body) => {
          bodies.push(body)
          return Response.json({
            results: body.changes.map((c) => ({
              table: c.table,
              id: c.id,
              status: 'applied',
              row: c.table === 'days' ? day({ version: 4, overnight_stop_id: NEW }) : { id: c.id, version: 1, day_id: D1, position: 0 },
            })),
          })
        },
      })
      await engine.syncNow()
      expect(bodies).toHaveLength(2)
      expect(bodies[0].changes.map((c) => c.table)).toEqual(['stops'])
      expect(bodies[1].changes).toEqual([
        expect.objectContaining({ table: 'days', base_version: 3, data: { overnight_stop_id: NEW } }),
      ])
      expect(await db.outbox.count()).toBe(0)
    })

    it('sends an overnight stop that is already synced as is, in one push', async () => {
      await db.days.put(day() as never)
      await db.stops.put({ id: 's-old', version: 1, day_id: D1, position: 0, deleted_at: null } as never)
      await enqueueChange(db, 'days', D1, { overnight_stop_id: 's-old' })
      const bodies: { changes: Record<string, unknown>[] }[] = []
      route({
        post: (body) => {
          bodies.push(body)
          return Response.json({
            results: [{ table: 'days', id: D1, status: 'applied', row: day({ version: 4, overnight_stop_id: 's-old' }) }],
          })
        },
      })
      await engine.syncNow()
      expect(bodies).toHaveLength(1)
      expect(bodies[0].changes[0]).toMatchObject({ table: 'days', data: { overnight_stop_id: 's-old' } })
    })
  })
})

describe('conflicts', () => {
  async function makeConflict() {
    await db.trips.put(tripRow() as never)
    await enqueueChange(db, 'trips', T1, { title: 'Mine' })
    const server = tripRow({ version: 2, title: 'Theirs' })
    const posts: unknown[] = []
    route({
      post: (body) => {
        posts.push(body)
        if (posts.length === 1) {
          return Response.json(
            { results: [{ table: 'trips', id: T1, status: 'conflict', row: server }] },
            { status: 409 },
          )
        }
        return Response.json({
          results: [
            { table: 'trips', id: T1, status: 'applied', row: tripRow({ version: 3, title: 'Mine' }) },
          ],
        })
      },
    })
    await engine.syncNow()
    return posts as { changes: Record<string, unknown>[] }[]
  }

  it('keeps both versions and holds the entry back from further pushes', async () => {
    const posts = await makeConflict()
    const [entry] = await db.outbox.toArray()
    expect(entry.conflict?.row).toMatchObject({ version: 2, title: 'Theirs' })
    expect((await db.trips.get(T1))?.title).toBe('Mine')
    await engine.syncNow()
    expect(posts).toHaveLength(1)
  })

  it('keep mine re-pushes with the server version as base', async () => {
    const posts = await makeConflict()
    const [entry] = await db.outbox.toArray()
    await engine.resolveConflict(entry.key, 'mine')
    expect(posts[1].changes[0]).toMatchObject({ base_version: 2, data: { title: 'Mine' } })
    expect(await db.outbox.count()).toBe(0)
    expect((await db.trips.get(T1))?.version).toBe(3)
  })

  it('keep theirs applies the server row and drops the entry', async () => {
    const posts = await makeConflict()
    const [entry] = await db.outbox.toArray()
    await engine.resolveConflict(entry.key, 'theirs')
    expect(await db.outbox.count()).toBe(0)
    expect(await db.trips.get(T1)).toMatchObject({ version: 2, title: 'Theirs' })
    expect(posts).toHaveLength(1)
  })

  describe('keep mine on a row someone else deleted', () => {
    const W1 = '00000000-0000-4000-8000-0000000000a1'
    const wish = (over: Record<string, unknown> = {}) => ({ id: W1, trip_id: T1, version: 1, created_at: NOW, updated_at: NOW, deleted_at: null, note: 'old', ...over })
    async function deletedByOther(answer: (n: number) => Response) {
      await db.wishlist_items.put(wish() as never)
      await enqueueChange(db, 'wishlist_items', W1, { note: 'mine' })
      const posts: { changes: Record<string, unknown>[] }[] = []
      route({
        post: (body) => {
          posts.push(body)
          return answer(posts.length)
        },
      })
      await engine.syncNow()
      return posts
    }
    const deleted = () => wish({ version: 3, deleted_at: NOW })

    it('sends an explicit restore on the deleted version and ends with the live row', async () => {
      const posts = await deletedByOther((n) =>
        n === 1
          ? Response.json({ results: [{ table: 'wishlist_items', id: W1, status: 'conflict', row: deleted() }] }, { status: 409 })
          : Response.json({ results: [{ table: 'wishlist_items', id: W1, status: 'applied', row: wish({ version: 4, note: 'mine' }) }] }),
      )
      const [entry] = await db.outbox.toArray()
      expect(posts[0].changes[0]).not.toHaveProperty('restore')
      await engine.resolveConflict(entry.key, 'mine')
      expect(posts[1].changes[0]).toMatchObject({ base_version: 3, restore: true, data: { note: 'mine' } })
      expect(await db.outbox.count()).toBe(0)
      expect(await db.wishlist_items.get(W1)).toMatchObject({ version: 4, note: 'mine', deleted_at: null })
    })

    it('does not ask for a restore when the server row is live', async () => {
      const posts = await deletedByOther((n) =>
        n === 1
          ? Response.json({ results: [{ table: 'wishlist_items', id: W1, status: 'conflict', row: wish({ version: 2, note: 'theirs' }) }] }, { status: 409 })
          : Response.json({ results: [{ table: 'wishlist_items', id: W1, status: 'applied', row: wish({ version: 3, note: 'mine' }) }] }),
      )
      const [entry] = await db.outbox.toArray()
      await engine.resolveConflict(entry.key, 'mine')
      expect(posts[1].changes[0]).not.toHaveProperty('restore')
    })

    it('keeps the written text to read when the server cannot restore the row', async () => {
      const posts = await deletedByOther((n) =>
        n === 1
          ? Response.json({ results: [{ table: 'wishlist_items', id: W1, status: 'conflict', row: deleted() }] }, { status: 409 })
          : Response.json({ results: [{ table: 'wishlist_items', id: W1, status: 'rejected', code: 'restore_impossible', message: 'x' }] }, { status: 409 }),
      )
      const [entry] = await db.outbox.toArray()
      await engine.resolveConflict(entry.key, 'mine')
      expect(posts[1].changes[0]).toMatchObject({ base_version: 3, restore: true })
      const [kept] = await db.outbox.toArray()
      expect(kept).toMatchObject({ quarantined: true, refused: { code: 'restore_impossible' }, data: { note: 'mine' } })
      expect(kept.conflict).toBeUndefined()
    })
  })

  describe('a deleted row of a table the server cannot restore', () => {
    const DAY = '00000000-0000-4000-8000-0000000000d2'
    const day = (over: Record<string, unknown> = {}) => ({ id: DAY, trip_id: T1, version: 1, created_at: NOW, updated_at: NOW, deleted_at: null, title: 'Old', ...over })

    it('keeps the typed text to read at once, without a Keep mine round trip', async () => {
      await db.days.put(day() as never)
      await enqueueChange(db, 'days', DAY, { title: 'Mine' })
      const posts: unknown[] = []
      route({
        post: (body) => {
          posts.push(body)
          return Response.json({ results: [{ table: 'days', id: DAY, status: 'conflict', row: day({ version: 3, deleted_at: NOW }) }] }, { status: 409 })
        },
      })
      await engine.syncNow()
      const [kept] = await db.outbox.toArray()
      expect(kept).toMatchObject({ quarantined: true, refused: { code: 'restore_impossible' }, data: { title: 'Mine' } })
      expect(kept.conflict).toBeUndefined()
      expect(posts).toHaveLength(1)
    })
  })

  describe('a private note created for a target that already has the author\'s own note', () => {
    const existing = { id: 'n-old', version: 4, deleted_at: null, trip_id: T1, day_id: D1, stop_id: null, author_user_id: 'u1', text: 'From the phone' }
    async function clash() {
      await db.trips.put(tripRow() as never)
      const { writeSaveNote } = await import('../../features/notes/local')
      const id = (await writeSaveNote(db, T1, { kind: 'day', id: D1 }, 'From the laptop'))!
      const posts: { changes: Record<string, unknown>[] }[] = []
      route({
        get: () => Response.json(pullBody({ trips: [tripRow()], private_notes: [] })),
        post: (body) => {
          posts.push(body)
          if (posts.length === 1) return Response.json({ results: [{ table: 'private_notes', id, status: 'conflict', row: existing }] }, { status: 409 })
          return Response.json({ results: [{ table: 'private_notes', id: existing.id, status: 'applied', row: { ...existing, version: 5, text: 'From the laptop' } }] })
        },
      })
      await engine.syncNow()
      return { id, posts }
    }

    it('ends as a conflict on the existing row and leaves no row under the new id', async () => {
      const { id } = await clash()
      expect(await db.private_notes.get(id)).toBeUndefined()
      expect(await db.outbox.get(`private_notes:${id}`)).toBeUndefined()
      expect(await db.private_notes.get('n-old')).toMatchObject({ text: 'From the phone' })
      const entry = await db.outbox.get('private_notes:n-old')
      expect(entry).toMatchObject({ id: 'n-old', base_version: 4, data: { text: 'From the laptop' } })
      expect(entry?.conflict?.row).toMatchObject({ text: 'From the phone' })
    })

    it('keep mine updates the existing note on its version', async () => {
      const { posts } = await clash()
      await engine.resolveConflict('private_notes:n-old', 'mine')
      expect(posts[1].changes[0]).toMatchObject({ table: 'private_notes', id: 'n-old', base_version: 4, data: { text: 'From the laptop' } })
      expect(await db.outbox.count()).toBe(0)
      expect(await db.private_notes.get('n-old')).toMatchObject({ version: 5, text: 'From the laptop' })
    })

    it('keep theirs keeps the existing note and the device ends with that one note', async () => {
      const { posts } = await clash()
      await engine.resolveConflict('private_notes:n-old', 'theirs')
      expect(posts).toHaveLength(1)
      expect(await db.outbox.count()).toBe(0)
      expect(await db.private_notes.toArray()).toEqual([expect.objectContaining({ id: 'n-old', text: 'From the phone' })])
    })

    it('leaves the existing note alone when the user deleted the sent create before the clash was answered', async () => {
      await db.trips.put(tripRow() as never)
      const { writeSaveNote } = await import('../../features/notes/local')
      const id = (await writeSaveNote(db, T1, { kind: 'day', id: D1 }, 'From the laptop'))!
      // The first answer was lost: the create counts as sent, then the user deletes the note.
      await db.outbox.put({ ...(await db.outbox.get(`private_notes:${id}`))!, sent: true })
      await enqueueChange(db, 'private_notes', id, {}, { deleted: true })
      expect(await db.outbox.get(`private_notes:${id}`)).toMatchObject({ deleteOnArrival: true })
      const posts: { changes: Record<string, unknown>[] }[] = []
      route({
        get: () => Response.json(pullBody({ trips: [tripRow()], private_notes: [existing] })),
        post: (body) => {
          posts.push(body)
          return Response.json({ results: [{ table: 'private_notes', id, status: 'conflict', row: existing }] }, { status: 409 })
        },
      })
      await engine.syncNow()
      expect(posts).toHaveLength(1)
      expect(await db.outbox.count()).toBe(0)
      expect(await db.private_notes.toArray()).toEqual([expect.objectContaining({ id: 'n-old', text: 'From the phone', deleted_at: null })])
    })

    it('keeps the typed text to copy or discard when the existing note has queued edits of its own', async () => {
      await db.trips.put(tripRow() as never)
      // The existing note's row is not stored here yet, but an edit of it waits in the outbox (held by its own conflict, so it is not pushed).
      await db.outbox.put({ key: 'private_notes:n-old', uid: 'u-old', seq: 1, table: 'private_notes', id: 'n-old', base_version: 4, deleted: false, data: { text: 'Edited on the phone' }, rev: 1, conflict: { row: existing } } as never)
      const { writeSaveNote } = await import('../../features/notes/local')
      const id = (await writeSaveNote(db, T1, { kind: 'day', id: D1 }, 'From the laptop'))!
      route({
        get: () => Response.json(pullBody({ trips: [tripRow()], private_notes: [] })),
        post: () => {
          return Response.json({ results: [{ table: 'private_notes', id, status: 'conflict', row: existing }] }, { status: 409 })
        },
      })
      await engine.syncNow()
      const kept = await db.outbox.get(`private_notes:${id}`)
      expect(kept).toMatchObject({ quarantined: true, refused: { code: 'note_exists' }, data: { text: 'From the laptop' } })
      expect(await db.outbox.get('private_notes:n-old')).toMatchObject({ data: { text: 'Edited on the phone' } })
      expect(await db.private_notes.get(id)).toBeUndefined()
      await engine.discardChange(`private_notes:${id}`)
      expect(await db.outbox.get(`private_notes:${id}`)).toBeUndefined()
      expect(await db.private_notes.get(id)).toBeUndefined()
      expect(await db.outbox.get('private_notes:n-old')).toBeTruthy()
    })
  })

  describe('private notes hidden with a deleted day', () => {
    const N1 = '00000000-0000-4000-8000-0000000000a1'
    const dayRow = { id: D1, version: 2, trip_id: T1, position: 0, deleted_at: null }
    const noteRow = { id: N1, version: 1, trip_id: T1, day_id: D1, stop_id: null, text: 'mine', deleted_at: null }

    async function deleteDayWithNote(result: 'conflict' | 'rejected') {
      await db.setMeta('cursor', '2026-11-09T10:00:00Z')
      await db.trips.put(tripRow() as never)
      await db.memberships.put({ trip_id: T1, role: 'owner' })
      await db.days.put({ ...dayRow, version: 1 } as never)
      await db.private_notes.put(noteRow as never)
      await writeDeleteDay(db, D1)
      expect((await db.private_notes.get(N1))?.deleted_at).toBeTruthy()
      route({
        get: () => {
          const whole = String(fetchMock.mock.calls.at(-1)?.[0]).includes('full_trips')
          return Response.json(pullBody({ trips: [tripRow()], days: whole ? [dayRow] : [], private_notes: whole ? [noteRow] : [] }))
        },
        post: () =>
          Response.json({
            results: [
              result === 'conflict'
                ? { table: 'days', id: D1, status: 'conflict', row: dayRow }
                : { table: 'days', id: D1, status: 'rejected', code: 'forbidden' },
            ],
          }),
      })
    }

    it('brings the notes back after Keep theirs on a day delete', async () => {
      await deleteDayWithNote('conflict')
      await engine.syncNow()
      await engine.resolveConflict('days:' + D1, 'theirs')
      await engine.syncNow()
      expect((await db.days.get(D1))?.deleted_at ?? null).toBeNull()
      expect((await db.private_notes.get(N1))?.deleted_at ?? null).toBeNull()
    })

    it('brings the notes back when the day delete is rejected', async () => {
      await deleteDayWithNote('rejected')
      await engine.syncNow()
      await engine.syncNow()
      expect((await db.days.get(D1))?.deleted_at ?? null).toBeNull()
      expect((await db.private_notes.get(N1))?.deleted_at ?? null).toBeNull()
    })

    async function refuseWithoutBefore(base_version: number | null) {
      await db.setMeta('cursor', '2026-11-09T10:00:00Z')
      await db.trips.put(tripRow() as never)
      await db.memberships.put({ trip_id: T1, role: 'owner' })
      await db.days.put({ ...dayRow, deleted_at: NOW } as never)
      await db.outbox.put({ key: `days:${D1}`, table: 'days', id: D1, base_version, deleted: true, data: { trip_id: T1 }, rev: 1 })
      route({
        get: () => {
          const whole = String(fetchMock.mock.calls.at(-1)?.[0]).includes('full_trips')
          return Response.json(pullBody({ trips: [tripRow()], days: whole ? [{ ...dayRow, version: 3 }] : [] }))
        },
        post: () => Response.json({ results: [{ table: 'days', id: D1, status: 'rejected', code: 'forbidden' }] }),
      })
    }

    it('refetches the trip when a refused delete had no stored copy, so the row comes back', async () => {
      await refuseWithoutBefore(2)
      await engine.syncNow()
      expect(await db.days.get(D1)).toMatchObject({ version: 3 })
      expect((await db.days.get(D1))?.deleted_at ?? null).toBeNull()
      expect((await db.getMeta<string[]>('refetch_trips')) ?? []).toEqual([])
      expect(fetchMock.mock.calls.some((c) => String(c[0]).includes(`full_trips=${T1}`))).toBe(true)
    })

    it('queues no refetch for a refused create', async () => {
      await refuseWithoutBefore(null)
      await engine.syncNow()
      expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('full_trips'))).toBe(false)
    })

    it('keeps a note hidden while its day is still deleted here', async () => {
      await deleteDayWithNote('conflict')
      await db.setMeta('refetch_trips', [T1])
      await engine.syncNow()
      expect((await db.private_notes.get(N1))?.deleted_at).toBeTruthy()
    })
  })

  it('keep theirs ends with a version the server delivered while the conflict was open', async () => {
    await makeConflict()
    const [entry] = await db.outbox.toArray()
    // The other member edited again; the pull skips the row but passes its cursor.
    let served = false
    const fresh = tripRow({ version: 3, title: 'Theirs again' })
    // Like the real cursor, a row comes once; a trip fetch (refetch) gets it whole.
    route({
      get: () => {
        const url = String(fetchMock.mock.calls.at(-1)?.[0])
        const whole = url.includes('full_trips')
        const body = pullBody({ trips: !served || whole ? [fresh] : [] })
        served = true
        return Response.json(body)
      },
    })
    await engine.syncNow()
    expect(await db.trips.get(T1)).toMatchObject({ title: 'Mine' })
    await engine.resolveConflict(entry.key, 'theirs')
    await engine.syncNow()
    expect(await db.trips.get(T1)).toMatchObject({ version: 3, title: 'Theirs again' })
    expect((await db.getMeta<string[]>('refetch_trips')) ?? []).toEqual([])
  })

  it('a refused change that restores the old row ends with the server row delivered meanwhile', async () => {
    let refuse = 0
    let served = false
    await db.trips.put(tripRow() as never)
    await enqueueChange(db, 'trips', T1, { start_date: '2027-01-01' })
    route({
      get: () => {
        const whole = String(fetchMock.mock.calls.at(-1)?.[0]).includes('full_trips')
        const body = pullBody({ trips: !served || whole ? [tripRow({ version: 3, title: 'Newer' })] : [] })
        served = true
        return Response.json(body)
      },
      post: () => {
        refuse += 1
        return refuse <= 2 ? Response.json({ detail: 'bad' }, { status: 422 }) : Response.json({ results: [{ table: 'trips', id: T1, status: 'rejected', code: 'invalid' }] })
      },
    })
    await engine.syncNow().catch(() => undefined) // the push fails, the pull still runs and skips the pending row
    await engine.syncNow()
    await engine.syncNow()
    expect(await db.outbox.count()).toBe(0)
    expect(await db.trips.get(T1)).toMatchObject({ version: 3, title: 'Newer' })
  })

  it('resolves each conflicting row on its own', async () => {
    const T2 = '00000000-0000-4000-8000-000000000002'
    await db.trips.bulkPut([tripRow(), tripRow({ id: T2, title: 'Two' })] as never)
    await enqueueChange(db, 'trips', T1, { title: 'M1' })
    await enqueueChange(db, 'trips', T2, { title: 'M2' })
    route({
      get: () =>
        Response.json(
          pullBody({
            memberships: [
              { trip_id: T1, role: 'owner' },
              { trip_id: T2, role: 'owner' },
            ],
          }),
        ),
      post: () =>
        Response.json(
          {
            results: [
              { table: 'trips', id: T1, status: 'conflict', row: tripRow({ version: 2, title: 'S1' }) },
              {
                table: 'trips',
                id: T2,
                status: 'conflict',
                row: tripRow({ id: T2, version: 2, title: 'S2' }),
              },
            ],
          },
          { status: 409 },
        ),
    })
    await engine.syncNow()
    await engine.resolveConflict(`trips:${T1}`, 'theirs')
    const left = await db.outbox.toArray()
    expect(left).toHaveLength(1)
    expect(left[0].id).toBe(T2)
    expect((await db.trips.get(T1))?.title).toBe('S1')
    expect((await db.trips.get(T2))?.title).toBe('M2')
  })

  describe('keep theirs on a stay conflict', () => {
    const dayRow = (id: string, position: number, stay: string | null) =>
      ({ id, version: 1, trip_id: T1, position, stay_id: stay, title: null, notes: null, overnight_stop_id: null, deleted_at: null })
    const stayRow = (id: string, position: number, nights: number, over: Record<string, unknown> = {}) =>
      ({ id, version: 1, trip_id: T1, place_id: 'p1', position, nights, notes: null, deleted_at: null, ...over })

    async function seed() {
      await db.trips.put(tripRow({ start_date: '2026-12-01', end_date: '2026-12-04' }) as never)
      await db.memberships.put({ trip_id: T1, role: 'owner' })
      await db.places.put({ id: 'p1', version: 1, name: 'P', lat: 1, lon: 1 } as never)
      await db.stays.bulkPut([stayRow('A', 0, 2), stayRow('B', 1, 2)] as never)
      await db.days.bulkPut([dayRow('a1', 0, 'A'), dayRow('a2', 1, 'A'), dayRow('b1', 2, 'B'), dayRow('b2', 3, 'B')] as never)
    }
    /** Queued day changes other than the position shifts that other days keep. */
    const dayChanges = async () =>
      (await db.outbox.where('table').equals('days').toArray()).filter(
        (e) => e.base_version === null || e.deleted || Object.keys(e.data).some((k) => k !== 'position'),
      )
    const hold = async (id: string, row: { id: string; version: number }) =>
      db.outbox.update(`stays:${id}`, { conflict: { row } })

    it('drops the queued day creates and leaves nights equal to the day count with contiguous positions', async () => {
      await seed()
      await writeSetStayNights(db, 'A', 4)
      expect((await readDays(db, T1)).length).toBe(6)
      await hold('A', stayRow('A', 0, 2, { version: 2 }))
      await engine.resolveConflict('stays:A', 'theirs')
      const days = await readDays(db, T1)
      expect(days.map((d) => d.id)).toEqual(['a1', 'a2', 'b1', 'b2'])
      expect(days.map((d) => d.position)).toEqual([0, 1, 2, 3])
      expect(days.filter((d) => d.stay_id === 'A')).toHaveLength(2)
      expect(await db.stays.get('A')).toMatchObject({ nights: 2, version: 2 })
      expect(await dayChanges()).toEqual([])
      expect((await readTrip(db, T1)).trip?.end_date).toBe('2026-12-04')
    })

    it('restores days removed by a nights decrease and re-derives nights from the day count', async () => {
      await seed()
      await writeSetStayNights(db, 'A', 1)
      await hold('A', stayRow('A', 0, 2, { version: 2 }))
      await engine.resolveConflict('stays:A', 'theirs')
      const days = await readDays(db, T1)
      expect(days.map((d) => d.id)).toEqual(['a1', 'a2', 'b1', 'b2'])
      expect(days.map((d) => d.position)).toEqual([0, 1, 2, 3])
      expect(await db.stays.get('A')).toMatchObject({ nights: 2 })
      expect(await dayChanges()).toEqual([])
    })

    it('does not queue a smaller nights value when the server has more nights than local days (days not pulled yet)', async () => {
      await seed()
      await writeSetStayNights(db, 'A', 4)
      await hold('A', stayRow('A', 0, 3, { version: 2 }))
      await engine.resolveConflict('stays:A', 'theirs')
      expect((await readDays(db, T1)).filter((d) => d.stay_id === 'A')).toHaveLength(2)
      expect(await db.stays.get('A')).toMatchObject({ nights: 3, version: 2 })
      expect(await db.outbox.get('stays:A')).toBeUndefined()
    })

    it('keeps other queued edits of the stay days', async () => {
      await seed()
      await enqueueChange(db, 'days', 'a1', { title: 'Beach', lodging_id: 'L1' })
      await writeSetStayNights(db, 'A', 4)
      await hold('A', stayRow('A', 0, 2, { version: 2 }))
      await engine.resolveConflict('stays:A', 'theirs')
      expect(await db.days.get('a1')).toMatchObject({ title: 'Beach', lodging_id: 'L1' })
      expect(await db.outbox.get('days:a1')).toMatchObject({ data: { title: 'Beach', lodging_id: 'L1' } })
      expect((await readDays(db, T1)).map((d) => d.id)).toEqual(['a1', 'a2', 'b1', 'b2'])
    })

    it('undoes a queued move into the stay but keeps the other edit of that day', async () => {
      await seed()
      await enqueueChange(db, 'days', 'b1', { stay_id: 'A', title: 'Moved' })
      await enqueueChange(db, 'stays', 'A', { notes: 'mine' })
      await hold('A', stayRow('A', 0, 2, { version: 2 }))
      await engine.resolveConflict('stays:A', 'theirs')
      expect(await db.days.get('b1')).toMatchObject({ stay_id: 'B', title: 'Moved' })
      const queued = await db.outbox.get('days:b1')
      expect(queued?.data).toEqual({ title: 'Moved' })
      expect(await db.outbox.get('stays:A')).toBeUndefined()
    })

    it('drops a pure queued move into the stay and restores the stay link', async () => {
      await seed()
      await enqueueChange(db, 'days', 'b1', { stay_id: 'A' })
      await enqueueChange(db, 'stays', 'A', { notes: 'mine' })
      await hold('A', stayRow('A', 0, 2, { version: 2 }))
      await engine.resolveConflict('stays:A', 'theirs')
      expect(await db.days.get('b1')).toMatchObject({ stay_id: 'B' })
      expect(await db.outbox.get('days:b1')).toBeUndefined()
      expect(await db.outbox.get('stays:A')).toBeUndefined()
    })

    it('leaves no day pointing at a stay the server deleted', async () => {
      await seed()
      await writeSetStayNights(db, 'A', 3)
      await hold('A', stayRow('A', 0, 2, { version: 2, deleted_at: NOW }))
      await engine.resolveConflict('stays:A', 'theirs')
      const days = await readDays(db, T1)
      expect(days.map((d) => d.id)).toEqual(['a1', 'a2', 'b1', 'b2'])
      expect(days.map((d) => d.stay_id)).toEqual([null, null, 'B', 'B'])
      expect(days.map((d) => d.position)).toEqual([0, 1, 2, 3])
      expect((await readStays(db, T1)).map((s) => s.id)).toEqual(['B'])
      expect(await dayChanges()).toEqual([])
    })
  })
})

describe('clear', () => {
  it('wipes every table', async () => {
    await db.trips.put(tripRow() as never)
    await enqueueChange(db, 'trips', T1, { title: 'x' })
    await db.setMeta('cursor', 'c')
    await db.clearAll()
    expect(await db.trips.count()).toBe(0)
    expect(await db.outbox.count()).toBe(0)
    expect(await db.getMeta('cursor')).toBeUndefined()
  })
})

describe('review fixes', () => {
  const T2 = '00000000-0000-4000-8000-000000000002'

  /** Every pending change answers `conflict` (held), so the push succeeds and the pull runs. */
  function heldResults() {
    const last = fetchMock.mock.calls.filter(([, i]) => i?.method === 'POST').at(-1)
    const changes = JSON.parse(last![1].body as string).changes as { table: string; id: string }[]
    return Response.json(
      { results: changes.map((c) => ({ table: c.table, id: c.id, status: 'conflict' })) },
      { status: 409 },
    )
  }

  it('keeps a trip created offline although memberships cannot contain it yet', async () => {
    await enqueueChange(db, 'trips', T1, { title: 'New offline' })
    await enqueueChange(db, 'days', D1, { trip_id: T1, position: 0 })
    route({
      get: () => Response.json(pullBody({ memberships: [] })),
      post: () => heldResults(),
    })
    await engine.syncNow()
    expect((await db.trips.get(T1))?.title).toBe('New offline')
    expect(await db.days.get(D1)).toBeDefined()
    expect(await db.outbox.count()).toBe(2)
  })

  it('keeps the owner role of a trip created locally after a pull without it', async () => {
    await db.memberships.put({ trip_id: T1, role: 'owner' })
    await enqueueChange(db, 'trips', T1, { title: 'New offline' })
    route({
      get: () => Response.json(pullBody({ memberships: [] })),
      post: () => heldResults(),
    })
    await engine.syncNow()
    expect(await db.memberships.get(T1)).toEqual({ trip_id: T1, role: 'owner' })
  })

  it('keeps a trip whose only pending create is a child day', async () => {
    await db.trips.put(tripRow() as never)
    await enqueueChange(db, 'days', D1, { trip_id: T1, position: 0 })
    route({
      get: () => Response.json(pullBody({ memberships: [] })),
      post: () => heldResults(),
    })
    await engine.syncNow()
    expect(await db.trips.get(T1)).toBeDefined()
    expect(await db.days.get(D1)).toBeDefined()
  })

  it('restores the pre-edit row when an update is rejected', async () => {
    await db.trips.put(tripRow({ title: 'Original' }) as never)
    await enqueueChange(db, 'trips', T1, { title: 'Bad' })
    await enqueueChange(db, 'trips', T1, { title: 'Worse' })
    route({
      post: () =>
        Response.json({ results: [{ table: 'trips', id: T1, status: 'rejected', code: 'invalid' }] }),
    })
    await engine.syncNow()
    expect((await db.trips.get(T1))?.title).toBe('Original')
  })

  it('without a server row in a conflict, keep theirs restores the pre-edit row', async () => {
    await db.trips.put(tripRow({ title: 'Original' }) as never)
    await enqueueChange(db, 'trips', T1, { title: 'Mine' })
    route({
      post: () =>
        Response.json({ results: [{ table: 'trips', id: T1, status: 'conflict' }] }, { status: 409 }),
    })
    await engine.syncNow()
    await engine.resolveConflict(`trips:${T1}`, 'theirs')
    expect(await db.outbox.count()).toBe(0)
    expect(await db.trips.get(T1)).toMatchObject({ version: 1, title: 'Original' })
  })

  it('keep theirs after a conflict whose server row is known stores that row', async () => {
    await db.trips.put(tripRow({ title: 'Original' }) as never)
    await enqueueChange(db, 'trips', T1, { title: 'Mine' })
    route({
      post: () =>
        Response.json(
          { results: [{ table: 'trips', id: T1, status: 'conflict', row: tripRow({ version: 5, title: 'S' }) }] },
          { status: 409 },
        ),
    })
    await engine.syncNow()
    await engine.resolveConflict(`trips:${T1}`, 'theirs')
    expect(await db.trips.get(T1)).toMatchObject({ version: 5, title: 'S' })
  })

  it('deleting a create while it is in flight sends a delete follow-up', async () => {
    await enqueueChange(db, 'trips', T1, { title: 'Doomed' })
    const bodies: { changes: Record<string, unknown>[] }[] = []
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return Response.json(pullBody())
      const body = JSON.parse(init.body as string)
      bodies.push(body)
      if (bodies.length === 1) {
        await enqueueChange(db, 'trips', T1, {}, { deleted: true })
        return Response.json({
          results: [{ table: 'trips', id: T1, status: 'applied', row: tripRow({ title: 'Doomed' }) }],
        })
      }
      return Response.json({
        results: [
          {
            table: 'trips',
            id: T1,
            status: 'applied',
            row: tripRow({ version: 2, deleted_at: NOW }),
          },
        ],
      })
    })
    await engine.syncNow()
    expect(bodies).toHaveLength(2)
    expect(bodies[1].changes[0]).toMatchObject({ table: 'trips', id: T1, base_version: 1, deleted: true })
    expect(await db.outbox.count()).toBe(0)
    expect((await db.trips.get(T1))?.deleted_at).toBeTruthy()
  })

  it('an edit during an in-flight push is kept and rebased on the server version', async () => {
    await db.trips.put(tripRow() as never)
    await enqueueChange(db, 'trips', T1, { title: 'First' })
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return Response.json(pullBody())
      await enqueueChange(db, 'trips', T1, { title: 'Second' })
      return Response.json({
        results: [{ table: 'trips', id: T1, status: 'applied', row: tripRow({ version: 2, title: 'First' }) }],
      })
    })
    // First run pushes "First"; the entry then carries "Second" on base 2 and is pushed next time.
    await engine.syncNow()
    const [entry] = await db.outbox.toArray()
    expect(entry).toMatchObject({ base_version: 2, data: { title: 'Second' } })
    expect((await db.trips.get(T1))?.title).toBe('Second')
  })

  it('401 and 403 stop the engine without scheduling a retry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await enqueueChange(db, 'trips', T1, { title: 'x' })
    route({ post: () => Response.json({ code: 'unauthorized', message: 'no' }, { status: 401 }) })
    await expect(engine.syncNow()).resolves.toBe('stopped')
    engine.start()
    await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBe(2))
    await vi.advanceTimersByTimeAsync(120_000)
    for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r))
    expect(fetchMock.mock.calls.length).toBe(2)
  })

  it('a 401 from the sync push is reported to the session-expiry hook', async () => {
    const seen = vi.fn()
    const off = onUnauthorized(seen)
    await enqueueChange(db, 'trips', T1, { title: 'x' })
    route({ post: () => Response.json({ code: 'unauthorized', message: 'no' }, { status: 401 }) })
    await engine.syncNow()
    off()
    expect(seen).toHaveBeenCalledWith('/sync')
  })

  it('a 401 from the sync push is reported exactly once', async () => {
    const seen = vi.fn()
    const off = onUnauthorized(seen)
    await enqueueChange(db, 'trips', T1, { title: 'x' })
    route({ post: () => Response.json({ code: 'unauthorized', message: 'no' }, { status: 401 }) })
    await engine.syncNow()
    off()
    expect(seen).toHaveBeenCalledTimes(1)
    expect(seen).toHaveBeenCalledWith('/sync')
  })

  describe('403', () => {
    const forbidden = () => Response.json({ code: 'forbidden', message: 'no' }, { status: 403 })

    it('a 403 on push refreshes the session with a safe request, retries once, and then reports blocked', async () => {
      await enqueueChange(db, 'trips', T1, { title: 'x' })
      route({ post: forbidden })
      await expect(engine.syncNow()).resolves.toBe('blocked')
      expect(getSyncBlocked()).toBe(true)
      const urls = fetchMock.mock.calls.map((c) => [c[0], c[1]?.method ?? 'GET'])
      expect(urls).toContainEqual(['/api/auth/me', 'GET'])
      expect(urls.filter(([, m]) => m === 'POST')).toHaveLength(2)
    })

    it('a 403 on pull reports blocked', async () => {
      route({ get: forbidden })
      await expect(engine.syncNow()).resolves.toBe('blocked')
      expect(getSyncBlocked()).toBe(true)
    })

    it('recovers silently when the retry after the session refresh succeeds', async () => {
      await enqueueChange(db, 'trips', T1, { title: 'x' })
      let posts = 0
      route({
        post: (body) => {
          posts += 1
          if (posts === 1) return forbidden()
          return Response.json({
            results: body.changes.map(() => ({ status: 'applied', row: tripRow({ version: 2, title: 'x' }) })),
          })
        },
      })
      await expect(engine.syncNow()).resolves.toBe('ok')
      expect(getSyncBlocked()).toBe(false)
    })

    it('clears the blocked state on a 401 and on stop', async () => {
      await enqueueChange(db, 'trips', T1, { title: 'x' })
      route({ post: forbidden })
      await engine.syncNow()
      expect(getSyncBlocked()).toBe(true)
      route({ post: () => new Response('no', { status: 401 }) })
      await expect(engine.syncNow()).resolves.toBe('stopped')
      expect(getSyncBlocked()).toBe(false)
      route({ post: forbidden })
      await engine.syncNow()
      expect(getSyncBlocked()).toBe(true)
      await engine.stop()
      expect(getSyncBlocked()).toBe(false)
    })

    it('does not retry on its own, and syncNow again is the retry path that clears the blocked state', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await enqueueChange(db, 'trips', T1, { title: 'x' })
      route({ post: forbidden })
      await expect(engine.syncNow()).resolves.toBe('blocked')
      const calls = fetchMock.mock.calls.length
      await vi.advanceTimersByTimeAsync(120_000)
      expect(fetchMock.mock.calls.length).toBe(calls)
      route({
        post: (body) =>
          Response.json({ results: body.changes.map(() => ({ status: 'applied', row: tripRow({ version: 2 }) })) }),
      })
      await expect(engine.syncNow()).resolves.toBe('ok')
      expect(getSyncBlocked()).toBe(false)
    })
  })

  it('sends the sync push to /api/sync as a POST with the CSRF token and JSON body', async () => {
    document.cookie = 'rumbo_csrf=tok'
    try {
      await enqueueChange(db, 'trips', T1, { title: 'x' })
      route({
        post: () =>
          Response.json({
            results: [{ table: 'trips', id: T1, status: 'applied', row: tripRow({ version: 2 }) }],
          }),
      })
      await engine.syncNow()
      const [url, init] = fetchMock.mock.calls.find(([, i]) => i?.method === 'POST')!
      expect(url).toBe('/api/sync')
      expect(init.method).toBe('POST')
      expect(init.credentials).toBe('include')
      const headers = new Headers(init.headers)
      expect(headers.get('X-CSRF-Token')).toBe('tok')
      expect(headers.get('Content-Type')).toBe('application/json')
      expect(JSON.parse(init.body as string)).toEqual({
        changes: [{ table: 'trips', id: T1, base_version: null, deleted: false, data: { title: 'x' } }],
      })
    } finally {
      document.cookie = 'rumbo_csrf=; max-age=0'
    }
  })

  it('stores full_trips rows and keeps the first response cursor', async () => {
    route({ get: () => Response.json(pullBody({ trips: [tripRow()] })) })
    await engine.syncNow()
    let call = 0
    route({
      get: () => {
        call += 1
        const memberships = [
          { trip_id: T1, role: 'owner' },
          { trip_id: T2, role: 'viewer' },
        ]
        return call === 1
          ? Response.json(pullBody({ memberships, cursor: 'c-first' }))
          : Response.json(
              pullBody({
                memberships,
                cursor: 'c-second',
                trips: [tripRow({ id: T2, title: 'Full' })],
                days: [{ id: D1, trip_id: T2, version: 1 }],
              }),
            )
      },
    })
    await engine.syncNow()
    expect((await db.trips.get(T2))?.title).toBe('Full')
    expect(await db.days.get(D1)).toBeDefined()
    expect(await db.getMeta('cursor')).toBe('c-first')
  })

  it('follows has_more with after=next_page and keeps the first cursor', async () => {
    const urls: string[] = []
    route({
      get: () => {
        const url = fetchMock.mock.calls[fetchMock.mock.calls.length - 1][0] as string
        urls.push(url)
        const after = new URL(url, 'http://x').searchParams.get('after')
        if (!after) {
          return Response.json(
            pullBody({ cursor: 'c-1', has_more: true, next_page: 'p1', trips: [tripRow()] }),
          )
        }
        if (after === 'p1') {
          return Response.json(
            pullBody({
              cursor: 'c-2',
              has_more: true,
              next_page: 'p2',
              days: [{ id: D1, trip_id: T1, version: 1 }],
            }),
          )
        }
        return Response.json(
          pullBody({ cursor: 'c-3', has_more: false, next_page: null, stops: [{ id: 's9', day_id: D1, version: 1 }] }),
        )
      },
    })
    await engine.syncNow()
    expect(urls).toHaveLength(3)
    expect(urls[1]).toContain('after=p1')
    expect(urls[2]).toContain('after=p2')
    expect((await db.trips.get(T1))?.title).toBe('Coast')
    expect(await db.days.get(D1)).toBeDefined()
    expect(await db.stops.get('s9')).toBeDefined()
    expect(await db.getMeta('cursor')).toBe('c-1')
  })

  it('pages the full_trips follow-up with the same since and full_trips', async () => {
    route({ get: () => Response.json(pullBody({ trips: [tripRow()] })) })
    await engine.syncNow()
    const urls: string[] = []
    route({
      get: () => {
        const url = fetchMock.mock.calls[fetchMock.mock.calls.length - 1][0] as string
        urls.push(url)
        const params = new URL(url, 'http://x').searchParams
        const memberships = [
          { trip_id: T1, role: 'owner' },
          { trip_id: T2, role: 'viewer' },
        ]
        if (!params.has('full_trips')) return Response.json(pullBody({ memberships, cursor: 'c-first' }))
        if (!params.has('after')) {
          return Response.json(
            pullBody({ memberships, has_more: true, next_page: 'q1', trips: [tripRow({ id: T2, title: 'Full' })] }),
          )
        }
        return Response.json(pullBody({ memberships, days: [{ id: D1, trip_id: T2, version: 1 }] }))
      },
    })
    await engine.syncNow()
    expect(urls).toHaveLength(3)
    expect(urls[2]).toContain('since=')
    expect(urls[2]).toContain(`full_trips=${T2}`)
    expect(urls[2]).toContain('after=q1')
    expect((await db.trips.get(T2))?.title).toBe('Full')
    expect(await db.days.get(D1)).toBeDefined()
    expect(await db.getMeta('cursor')).toBe('c-first')
  })

  it('stores nothing and keeps the cursor when a later page fails', async () => {
    route({ get: () => Response.json(pullBody({ cursor: 'old' })) })
    await engine.syncNow()
    route({
      get: () => {
        const url = fetchMock.mock.calls[fetchMock.mock.calls.length - 1][0] as string
        return url.includes('after=')
          ? new Response('boom', { status: 500 })
          : Response.json(pullBody({ cursor: 'new', has_more: true, next_page: 'p1', trips: [tripRow()] }))
      },
    })
    expect(await engine.syncNow()).toBe('retry')
    expect(await db.trips.get(T1)).toBeUndefined()
    expect(await db.getMeta('cursor')).toBe('old')
  })

  it('applying the same pull twice is idempotent', async () => {
    const body = pullBody({ trips: [tripRow({ version: 2, title: 'Same' })] })
    route({ get: () => Response.json(body) })
    await engine.syncNow()
    await engine.syncNow()
    expect(await db.trips.toArray()).toHaveLength(1)
    expect(await db.trips.get(T1)).toMatchObject({ version: 2, title: 'Same' })
  })

  it('stop() waits for the run in flight', async () => {
    let release!: (r: Response) => void
    fetchMock.mockImplementation(() => new Promise<Response>((r) => (release = r)))
    const run = engine.syncNow()
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled())
    let stopped = false
    const stopping = engine.stop().then(() => (stopped = true))
    await new Promise((r) => setTimeout(r, 20))
    expect(stopped).toBe(false)
    release(Response.json(pullBody()))
    await stopping
    await run
    expect(stopped).toBe(true)
  })
})

describe('offline tiles of trips that leave the device', () => {
  it('purges the cached photo thumbnails of a trip that is no longer in memberships', async () => {
    purgeTripPhotoThumbs.mockClear()
    await db.trips.put(tripRow() as never)
    route({ get: () => Response.json(pullBody({ memberships: [] })) })
    await engine.syncNow()
    expect(purgeTripPhotoThumbs).toHaveBeenCalledWith(T1)
  })

  it('keeps the photo thumbnails of live trips', async () => {
    purgeTripPhotoThumbs.mockClear()
    route({ get: () => Response.json(pullBody({ trips: [tripRow()] })) })
    await engine.syncNow()
    expect(purgeTripPhotoThumbs).not.toHaveBeenCalled()
  })

  it('deletes the tiles of a trip that is no longer in memberships', async () => {
    deleteTripTiles.mockClear()
    await db.trips.put(tripRow() as never)
    route({ get: () => Response.json(pullBody({ memberships: [] })) })
    await engine.syncNow()
    expect(deleteTripTiles).toHaveBeenCalledWith(T1)
  })

  it('deletes the tiles of a trip that arrives as a tombstone', async () => {
    deleteTripTiles.mockClear()
    route({
      get: () =>
        Response.json(pullBody({ trips: [tripRow({ version: 2, deleted_at: NOW })] })),
    })
    await engine.syncNow()
    expect(deleteTripTiles).toHaveBeenCalledWith(T1)
  })

  it('keeps the tiles of live trips', async () => {
    deleteTripTiles.mockClear()
    route({ get: () => Response.json(pullBody({ trips: [tripRow()] })) })
    await engine.syncNow()
    expect(deleteTripTiles).not.toHaveBeenCalled()
  })
})

describe('navigator offline', () => {
  let online: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  })

  it('skips sync runs while navigator is offline and keeps the outbox', async () => {
    await enqueueChange(db, 'trips', T1, { title: 'x' })
    await expect(engine.syncNow()).resolves.toBe('retry')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(await db.outbox.count()).toBe(1)
  })

  it('does not start a run or a backoff timer on start or on an outbox write while offline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    engine.start()
    await enqueueChange(db, 'trips', T1, { title: 'x' })
    for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r))
    await vi.advanceTimersByTimeAsync(120_000)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('runs and drains the outbox when the online event fires', async () => {
    await db.trips.put(tripRow() as never)
    await enqueueChange(db, 'trips', T1, { title: 'x' })
    engine.start()
    for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r))
    expect(fetchMock).not.toHaveBeenCalled()
    online.mockReturnValue(true)
    route({
      post: (body) =>
        Response.json({
          results: body.changes.map((c) => ({
            table: c.table,
            id: c.id,
            status: 'applied',
            row: tripRow({ title: 'x', version: 2 }),
          })),
        }),
    })
    window.dispatchEvent(new Event('online'))
    await vi.waitFor(async () => expect(await db.outbox.count()).toBe(0))
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true)
  })
})

describe('trip destination', () => {
  const PL = '00000000-0000-4000-8000-0000000000a1'
  const place = {
    id: PL, name: 'Lisbon', longitude: -9.1, latitude: 38.7, address: null,
    country_code: 'PT', timezone: 'Europe/Lisbon', category: 'city',
  }
  // Columns of the backend's sync TripRow (backend/src/rumbo/sync/schemas.py); created_at is ignored by the server.
  const TRIP_COLUMNS = [
    'title', 'start_date', 'end_date', 'travel_style', 'vehicle_profile', 'max_drive_minutes_per_day',
    'ev_range_km', 'daily_budget_minor', 'daily_budget_currency', 'cover_image_url', 'destination_place_id',
    'created_at',
  ]
  const DAY_COLUMNS = ['trip_id', 'position', 'title', 'notes', 'overnight_stop_id']

  async function pushCreated(style: 'city_trip' | 'road_trip') {
    await writeCreateTripWithDestination(
      db,
      { id: T1, title: 'Lisbon', travel_style: style, start_date: '2026-12-01', end_date: '2026-12-03' },
      place,
    )
    let changes: Record<string, unknown>[] = []
    route({
      get: () => Response.json(pullBody({ memberships: [] })),
      post: (body) => {
        changes = body.changes
        return Response.json({
          results: body.changes.map((c) => ({ table: c.table, id: c.id, status: 'applied', row: { id: c.id, version: 1, deleted_at: null, ...(c.data as object) } })),
        })
      },
    })
    await engine.syncNow()
    return changes
  }

  it('pushes a city trip created offline: trip with destination, its first stay, days in it, no place, no stop', async () => {
    const changes = await pushCreated('city_trip')
    expect(changes.map((c) => c.table)).toEqual(['trips', 'stays', 'days', 'days', 'days'])
    const trip = changes[0].data as Record<string, unknown>
    expect(trip.destination_place_id).toBe(PL)
    expect(Object.keys(trip).every((k) => TRIP_COLUMNS.includes(k))).toBe(true)
    const stay = changes[1].data as Record<string, unknown>
    expect(Object.keys(stay).sort()).toEqual(['nights', 'notes', 'place_id', 'position', 'trip_id'])
    expect(stay).toMatchObject({ trip_id: T1, place_id: PL, position: 0, nights: 3 })
    for (const d of changes.slice(2)) {
      expect(Object.keys(d.data as object).sort()).toEqual([...DAY_COLUMNS, 'stay_id'].sort())
      expect((d.data as Record<string, unknown>).trip_id).toBe(T1)
      expect((d.data as Record<string, unknown>).stay_id).toBe(changes[1].id)
    }
    expect(changes.some((c) => c.table === 'places')).toBe(false)
  })

  it('pushes a road trip with its first stop after the days, still no place', async () => {
    const changes = await pushCreated('road_trip')
    expect(changes.map((c) => c.table)).toEqual(['trips', 'days', 'days', 'days', 'stops'])
    expect((changes[4].data as Record<string, unknown>).place_id).toBe(PL)
  })

  it('stores a pulled trip with destination_place_id and joins the destination', async () => {
    route({
      get: () =>
        Response.json(
          pullBody({
            trips: [tripRow({ destination_place_id: PL })],
            places: [{ id: PL, version: 1, deleted_at: null, name: 'Lisbon', longitude: -9.1, latitude: 38.7, country_code: 'PT', timezone: 'Europe/Lisbon' }],
          }),
        ),
    })
    await engine.syncNow()
    expect((await db.trips.get(T1))?.destination_place_id).toBe(PL)
    expect((await readTrip(db, T1)).trip?.destination).toMatchObject({ id: PL, name: 'Lisbon' })
  })
})

describe('place create cap', () => {
  it('pushes 60 new places in chunks of at most 50 creates, all applied, with stops after their places', async () => {
    for (let i = 0; i < 60; i += 1) {
      await enqueueChange(db, 'places', `p${i}`, { name: `P${i}`, longitude: 0, latitude: 0, country_code: 'PT' })
    }
    await enqueueChange(db, 'stops', 's1', { place_id: 'p59', name: 'S' })
    const pushes: { table: string }[][] = []
    route({
      post: (body) => {
        pushes.push(body.changes as { table: string }[])
        return Response.json({
          results: body.changes.map((c) => ({ table: c.table, id: c.id, status: 'applied', row: { id: c.id, version: 1, deleted_at: null, ...(c.data as object) } })),
        })
      },
    })
    await expect(engine.syncNow()).resolves.toBe('ok')
    for (const p of pushes) expect(p.filter((c) => c.table === 'places').length).toBeLessThanOrEqual(50)
    expect(pushes.length).toBeGreaterThan(1)
    expect(await db.outbox.count()).toBe(0)
    expect(await db.places.count()).toBe(60)
    const stopPush = pushes.findIndex((p) => p.some((c) => c.table === 'stops'))
    const lastPlacePush = pushes.map((p) => p.some((c) => c.table === 'places')).lastIndexOf(true)
    expect(stopPush).toBeGreaterThanOrEqual(lastPlacePush)
  })
})

describe('push order of position-less creates', () => {
  it('pushes three position-less checklist creates in the order they were queued', async () => {
    // Keys sort a < b < c; queued c, a, b so key order differs from queue order.
    for (const id of ['c-item', 'a-item', 'b-item']) {
      await enqueueChange(db, 'checklist_items', id, { trip_id: T1, text: id })
    }
    const order: string[] = []
    route({
      post: (body) => {
        order.push(...body.changes.map((c) => c.id as string))
        return Response.json({
          results: body.changes.map((c) => ({ table: c.table, id: c.id, status: 'applied', row: { id: c.id, version: 1, deleted_at: null, ...(c.data as object) } })),
        })
      },
    })
    await engine.syncNow()
    expect(order).toEqual(['c-item', 'a-item', 'b-item'])
  })
})

describe('discardChange', () => {
  const S1 = '00000000-0000-4000-8000-0000000000a1'
  it('drops a quarantined edit and restores the row from before the edit', async () => {
    await db.trips.put(tripRow() as never)
    await enqueueChange(db, 'trips', T1, { title: 'Broken' })
    await db.outbox.update(`trips:${T1}`, { quarantined: true })
    route({})
    await engine.discardChange(`trips:${T1}`)
    expect(await db.outbox.count()).toBe(0)
    expect((await db.trips.get(T1))?.title).toBe('Coast')
  })

  it('drops a quarantined create together with its held dependents and removes their local rows', async () => {
    await enqueueChange(db, 'days', D1, { trip_id: T1, date: '2026-12-01', position: 0 })
    await enqueueChange(db, 'stops', S1, { day_id: D1, name: 'Stop', position: 0 })
    await db.outbox.update(`days:${D1}`, { quarantined: true })
    route({})
    await engine.discardChange(`days:${D1}`)
    expect(await db.outbox.count()).toBe(0)
    expect(await db.days.get(D1)).toBeUndefined()
    expect(await db.stops.get(S1)).toBeUndefined()
  })

  it('discarding one quarantined create leaves another quarantined create and its dependents', async () => {
    const D2 = '00000000-0000-4000-8000-0000000000d2'
    const S2 = '00000000-0000-4000-8000-0000000000a2'
    await enqueueChange(db, 'days', D1, { trip_id: T1, date: '2026-12-01', position: 0 })
    await enqueueChange(db, 'days', D2, { trip_id: T1, date: '2026-12-02', position: 1 })
    await enqueueChange(db, 'stops', S1, { day_id: D1, name: 'A', position: 0 })
    await enqueueChange(db, 'stops', S2, { day_id: D2, name: 'B', position: 0 })
    await db.outbox.update(`days:${D1}`, { quarantined: true })
    await db.outbox.update(`days:${D2}`, { quarantined: true })
    route({})
    await engine.discardChange(`days:${D1}`)
    expect((await db.outbox.toArray()).map((e) => e.id).sort()).toEqual([D2, S2].sort())
    expect(await db.days.get(D2)).toBeDefined()
    expect(await db.stops.get(S2)).toBeDefined()
  })

  it('keeps the local row of a discarded edit that has no stored before copy', async () => {
    await db.trips.put(tripRow({ title: 'Local' }) as never)
    await db.outbox.put({ key: `trips:${T1}`, table: 'trips', id: T1, base_version: 1, deleted: false, data: { title: 'x' }, rev: 1, quarantined: true })
    route({})
    await engine.discardChange(`trips:${T1}`)
    expect(await db.outbox.count()).toBe(0)
    expect((await db.trips.get(T1))?.title).toBe('Local')
  })

  it('asks the next pull for the affected trip in full and syncs', async () => {
    await db.setMeta('cursor', '2026-11-09T10:00:00Z')
    await db.trips.put(tripRow() as never)
    await enqueueChange(db, 'trips', T1, { title: 'Broken' })
    await db.outbox.update(`trips:${T1}`, { quarantined: true })
    route({})
    await engine.discardChange(`trips:${T1}`)
    await vi.waitFor(() => expect(fetchMock.mock.calls.some((c) => String(c[0]).includes(`full_trips=${T1}`))).toBe(true))
  })

  it('resolves the trip of a discarded stop via its day and refetches only that trip', async () => {
    await db.setMeta('cursor', '2026-11-09T10:00:00Z')
    await db.days.put({ id: D1, trip_id: T1, date: '2026-12-01', position: 0, version: 1, deleted_at: null } as never)
    await db.stops.put({ id: S1, day_id: D1, name: 'Stop', position: 0, version: 1, deleted_at: null } as never)
    await enqueueChange(db, 'stops', S1, { name: 'Broken' })
    await db.outbox.update(`stops:${S1}`, { quarantined: true })
    route({})
    await engine.discardChange(`stops:${S1}`)
    expect(await db.getMeta('cursor')).toBe('2026-11-09T10:00:00Z')
    await vi.waitFor(() => expect(fetchMock.mock.calls.some((c) => String(c[0]).includes(`full_trips=${T1}`))).toBe(true))
  })

  it('keeps trips queued by a discard while a pull is in flight', async () => {
    const T2 = '00000000-0000-4000-8000-0000000000b2'
    await db.setMeta('cursor', '2026-11-09T10:00:00Z')
    await db.setMeta('refetch_trips', [T1])
    let release: () => void = () => undefined
    const gate = new Promise<void>((r) => { release = r })
    route({
      get: async () => {
        await gate
        return Response.json(pullBody())
      },
    })
    const run = engine.syncNow()
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled())
    await db.setMeta('refetch_trips', [T1, T2])
    release()
    await run
    expect(await db.getMeta('refetch_trips')).toEqual([T2])
  })

  it('leaves unrelated entries alone and ignores entries that are not quarantined', async () => {
    await db.trips.put(tripRow() as never)
    await enqueueChange(db, 'trips', T1, { title: 'Still pending' })
    route({})
    await engine.discardChange(`trips:${T1}`)
    expect(await db.outbox.count()).toBe(1)
  })
})

describe('later chunks and sign-out hygiene', () => {
  it('does not post a stop in a later chunk whose place create was quarantined in an earlier chunk', async () => {
    for (let i = 0; i < 51; i += 1) {
      await enqueueChange(db, 'places', `p${i}`, { name: `P${i}`, longitude: 0, latitude: 0, country_code: 'PT' })
    }
    await enqueueChange(db, 'stops', 's1', { place_id: 'p10', name: 'S' })
    await db.outbox.update('places:p10', { failures: 2 })
    const posted: string[] = []
    route({
      post: (body) => {
        if (body.changes.some((c) => c.id === 'p10')) return new Response('bad', { status: 422 })
        posted.push(...body.changes.map((c) => c.id as string))
        return Response.json({
          results: body.changes.map((c) => ({ table: c.table, id: c.id, status: 'applied', row: { id: c.id, version: 1, deleted_at: null, ...(c.data as object) } })),
        })
      },
    })
    await engine.syncNow()
    expect((await db.outbox.get('places:p10'))?.quarantined).toBe(true)
    expect(posted).not.toContain('s1')
    expect(await db.outbox.get('stops:s1')).toBeDefined()
  })

  it('clears rejected-row errors on stop so the next user does not see them', async () => {
    addSyncErrors([{ table: 'trips', id: T1, code: 'forbidden' }])
    await engine.stop()
    expect(getSyncErrors()).toEqual([])
  })
})

describe('lodgings', () => {
  const lodgingRow = { id: 'L1', trip_id: T1, place_id: 'p1', booking_id: null, notes: null, version: 1, deleted_at: null }
  const applied = (body: { changes: Record<string, unknown>[] }) =>
    Response.json({
      results: body.changes.map((c) => ({
        table: c.table,
        id: c.id,
        status: 'applied',
        row: { id: c.id, version: 1, deleted_at: null, ...(c.data as object) },
      })),
    })

  it('stores pulled lodgings and day lodging_ids, and drops lodgings with their trip', async () => {
    const dayRow = { id: D1, trip_id: T1, position: 0, lodging_id: 'L1', version: 1, deleted_at: null }
    route({ get: () => Response.json(pullBody({ trips: [tripRow()], lodgings: [lodgingRow], days: [dayRow] })) })
    await engine.syncNow()
    expect(await db.lodgings.get('L1')).toMatchObject({ place_id: 'p1' })
    expect(await db.days.get(D1)).toMatchObject({ lodging_id: 'L1' })
    route({ get: () => Response.json(pullBody({ memberships: [], trips: [] })) })
    await engine.syncNow()
    expect(await db.lodgings.count()).toBe(0)
  })

  const hotelPlace = {
    id: 'p1', version: 1, name: 'Hotel Sol', longitude: -9, latitude: 38, address: null,
    country_code: 'PT', timezone: 'Europe/Lisbon', category: 'hotel', deleted_at: null,
  }

  it('shows a lodging once its place arrives in a later pull', async () => {
    const dayRow = { id: D1, trip_id: T1, position: 0, lodging_id: 'L1', version: 1, deleted_at: null }
    route({ get: () => Response.json(pullBody({ trips: [tripRow()], lodgings: [lodgingRow], days: [dayRow] })) })
    await engine.syncNow()
    expect(await db.lodgings.get('L1')).toBeDefined()
    expect(await readLodgings(db, T1)).toEqual([])
    route({ get: () => Response.json(pullBody({ places: [hotelPlace] })) })
    await engine.syncNow()
    const all = await readLodgings(db, T1)
    expect(all.map((l) => [l.id, l.place.name, l.days.map((d) => d.id)])).toEqual([['L1', 'Hotel Sol', [D1]]])
  })

  it('shows a lodging whose place sits on a later page of the same pull', async () => {
    route({
      get: () => {
        const url = fetchMock.mock.calls[fetchMock.mock.calls.length - 1][0] as string
        const after = new URL(url, 'http://x').searchParams.get('after')
        return Response.json(
          after
            ? pullBody({ places: [hotelPlace] })
            : pullBody({ has_more: true, next_page: 'p1', trips: [tripRow()], lodgings: [lodgingRow], days: [{ id: D1, trip_id: T1, position: 0, lodging_id: 'L1', version: 1, deleted_at: null }] }),
        )
      },
    })
    await engine.syncNow()
    expect((await readLodgings(db, T1)).map((l) => l.place.name)).toEqual(['Hotel Sol'])
  })

  it('keeps a trip whose only pending create is a lodging', async () => {
    await db.trips.put(tripRow() as never)
    await enqueueChange(db, 'lodgings', 'L1', { trip_id: T1, place_id: 'p1', booking_id: null, notes: null })
    route({ get: () => Response.json(pullBody({ memberships: [] })), post: () => new Response('down', { status: 503 }) })
    await engine.syncNow()
    expect(await db.trips.get(T1)).toBeDefined()
  })

  it('pushes lodging creates before the days that point at them and lodging deletes after the days', async () => {
    await db.trips.put(tripRow() as never)
    await db.days.put({ id: D1, trip_id: T1, position: 0, version: 1, lodging_id: 'Lold', deleted_at: null })
    await db.lodgings.put({ ...lodgingRow, id: 'Lold' } as never)
    await enqueueChange(db, 'days', D1, { lodging_id: null })
    await enqueueChange(db, 'lodgings', 'Lold', {}, { deleted: true })
    await enqueueChange(db, 'days', 'D2', { trip_id: T1, position: 1, lodging_id: 'L1' })
    await enqueueChange(db, 'lodgings', 'L1', { trip_id: T1, place_id: 'p1', booking_id: null, notes: null })
    const order: string[] = []
    route({ post: (body) => (order.push(...body.changes.map((c) => `${c.table}:${c.id}${c.deleted ? ':del' : ''}`)), applied(body)) })
    await engine.syncNow()
    expect(order.indexOf('lodgings:L1')).toBeLessThan(order.indexOf('days:D2'))
    expect(order.indexOf(`days:${D1}`)).toBeLessThan(order.indexOf('lodgings:Lold:del'))
    expect(await db.outbox.count()).toBe(0)
  })

  it('pushes a lodging without the booking created in the same push, then links it as an update', async () => {
    await db.trips.put(tripRow() as never)
    await enqueueChange(db, 'bookings', 'B1', { trip_id: T1, type: 'accommodation' })
    await enqueueChange(db, 'lodgings', 'L1', { trip_id: T1, place_id: 'p1', booking_id: 'B1', notes: null })
    const pushed: Record<string, unknown>[] = []
    route({
      post: (body) => {
        pushed.push(...body.changes)
        return Response.json({
          results: body.changes.map((c) => ({
            table: c.table,
            id: c.id,
            status: 'applied',
            row: { id: c.id, version: c.base_version === null ? 1 : 2, deleted_at: null, ...(c.data as object) },
          })),
        })
      },
    })
    await engine.syncNow()
    const lodgingPushes = pushed.filter((c) => c.table === 'lodgings')
    expect(lodgingPushes[0]).toMatchObject({ base_version: null })
    expect(lodgingPushes[0].data).not.toHaveProperty('booking_id')
    expect(lodgingPushes[1]).toMatchObject({ base_version: 1, data: { booking_id: 'B1' } })
    expect(await db.outbox.count()).toBe(0)
    expect(await db.lodgings.get('L1')).toMatchObject({ booking_id: 'B1' })
  })

  it('pushes the booking link at once when the booking already exists on the server', async () => {
    await db.trips.put(tripRow() as never)
    await enqueueChange(db, 'lodgings', 'L1', { trip_id: T1, place_id: 'p1', booking_id: 'Bold', notes: null })
    const pushed: Record<string, unknown>[] = []
    route({ post: (body) => (pushed.push(...body.changes), applied(body)) })
    await engine.syncNow()
    expect(pushed.filter((c) => c.table === 'lodgings')).toHaveLength(1)
    expect(pushed[0].data).toMatchObject({ booking_id: 'Bold' })
  })

  it('pushes a lodging update without a booking created in the same push, keeps its other fields, then links it', async () => {
    await db.trips.put(tripRow() as never)
    await db.lodgings.put(lodgingRow as never)
    await enqueueChange(db, 'bookings', 'B1', { trip_id: T1, type: 'accommodation' })
    await enqueueChange(db, 'lodgings', 'L1', { notes: 'late', booking_id: 'B1' })
    const serverRows: Record<string, Record<string, unknown>> = {}
    const pushed: Record<string, unknown>[] = []
    route({
      post: (body) => {
        pushed.push(...body.changes)
        return Response.json({
          results: body.changes.map((c) => ({
            table: c.table,
            id: c.id,
            status: 'applied',
            row: (serverRows[c.id as string] = {
              ...(serverRows[c.id as string] ?? lodgingRow),
              id: c.id,
              version: ((c.base_version as number | null) ?? 0) + 1,
              ...(c.data as object),
            }),
          })),
        })
      },
    })
    await engine.syncNow()
    const updates = pushed.filter((c) => c.table === 'lodgings')
    expect(updates[0]).toMatchObject({ base_version: 1, data: { notes: 'late' } })
    expect(updates[0].data).not.toHaveProperty('booking_id')
    expect(updates[1]).toMatchObject({ base_version: 2, data: { booking_id: 'B1' } })
    expect(await db.outbox.count()).toBe(0)
    expect(await db.lodgings.get('L1')).toMatchObject({ booking_id: 'B1', notes: 'late' })
  })
})

describe('pull of fuel settings', () => {
  it('stores the fuel fields on the local trip row and exposes them on the trip', async () => {
    const fuel = {
      fuel_consumption_per_100: '7.50',
      fuel_price: '1.7890',
      fuel_price_currency: 'USD',
      fuel_price_trip: '1.6500',
      fuel_price_rate_date: '2026-12-01',
    }
    route({ get: () => Response.json(pullBody({ trips: [{ ...tripRow(), ...fuel }] })) })
    await engine.syncNow()
    expect(await db.trips.get(T1)).toMatchObject(fuel)
    expect((await readTrip(db, T1)).trip).toMatchObject(fuel)
  })
})

describe('split drive (rumbo-1g4.3): push order the server needs', () => {
  const day = (id: string, position: number, extra: Record<string, unknown> = {}) => ({
    id, version: 2, trip_id: T1, position, title: null, notes: null, overnight_stop_id: null, stay_id: 'st1', lodging_id: null, deleted_at: null, ...extra,
  })
  const stopRow = (id: string, day_id: string, position: number) => ({
    id, version: 3, day_id, place_id: 'pl', position, kind: 'sight', planned_arrival: null, planned_departure: null, duration_minutes: null, notes: null, source: 'manual', deleted_at: null,
  })
  const place = (id: string) => ({ id, name: id, longitude: 0, latitude: 0, address: null, country_code: 'ES', timezone: 'Europe/Madrid', category: 'hotel', bbox: null })
  const candidate = (id: string) => ({ place: place(id), category: 'hotel', distance_m: 1, services: null, has_charger_nearby: false })
  const suggestion = () => ({
    travel_style: 'road_trip', limit_minutes: 480, total_minutes: 900,
    nights: [{ index: 1, longitude: 0, latitude: 0, drive_minutes: 400, stop_ids: ['a'], candidates: [candidate('c1')] }],
    last_part_minutes: 500, last_part_stop_ids: ['b', 'c'],
  })

  async function seed(lodgingDays: string[]) {
    await db.setMeta('cursor', 'c')
    await db.trips.put(tripRow({ start_date: '2026-12-01', end_date: '2026-12-03' }))
    await db.memberships.put({ trip_id: T1, role: 'editor' })
    await db.stays.put({ id: 'st1', version: 1, trip_id: T1, place_id: 'pl', position: 0, nights: 3, notes: null, deleted_at: null })
    await db.lodgings.put({ id: 'L1', version: 1, trip_id: T1, place_id: 'pl', booking_id: null, notes: 'keep', deleted_at: null })
    await db.places.put({ id: 'pl', version: 1, name: 'pl', longitude: 0, latitude: 0, country_code: 'ES', deleted_at: null })
    await db.days.bulkPut([day('d1', 0, { lodging_id: lodgingDays.includes('d1') ? 'L1' : null, overnight_stop_id: 'c' }), day('d2', 1, { lodging_id: lodgingDays.includes('d2') ? 'L1' : null }), day('d3', 2)])
    await db.stops.bulkPut([stopRow('a', 'd1', 0), stopRow('b', 'd1', 1), stopRow('c', 'd1', 2)])
  }

  /** Pushes until quiet; answers every change as applied with the local row (the server's answer to a clean push), and records the order. */
  async function syncAll(conflictOnce?: { key: string; version: number }) {
    const pushes: string[][] = []
    const local = new Map<string, Record<string, unknown>>()
    for (const t of db.tables) for (const r of await t.toArray()) local.set(`${t.name}:${(r as { id: string }).id}`, r as Record<string, unknown>)
    let conflicted = false
    route({
      post: (body) => {
        // The server applies one push in table order (then request order), whatever order the client sent.
        const serverOrder = [...body.changes].sort((x, y) => SYNC_TABLES.indexOf(x.table as never) - SYNC_TABLES.indexOf(y.table as never))
        pushes.push(serverOrder.map((c) => `${c.table}:${c.id}${c.deleted ? ':delete' : ''}${c.base_version === null ? ':create' : ''}`))
        return Response.json({
          results: body.changes.map((c) => {
            const key = `${c.table}:${c.id}`
            const row = { ...(local.get(key) ?? {}), id: c.id, version: ((c.base_version as number | null) ?? 0) + 1 }
            if (conflictOnce && key === conflictOnce.key && !conflicted) {
              conflicted = true
              return { table: c.table, id: c.id, status: 'conflict', row: { ...row, version: conflictOnce.version, deleted_at: null } }
            }
            return { table: c.table, id: c.id, status: 'applied', row: { ...row, deleted_at: c.deleted ? NOW : null } }
          }),
        })
      },
    })
    await engine.syncNow()
    return pushes
  }

  /** Exact row match (`table:id`, any :delete/:create suffix): random new ids can start like 'd2'. */
  const indexOf = (order: string[], key: string) => order.findIndex((k) => k === key || k.startsWith(`${key}:`))

  it('never moves a lodging day by day: the old row stays on day 1 and a fresh row takes the last part', async () => {
    await seed(['d1', 'd2'])
    const result = await writeSplitDrive(db, T1, 'd1', suggestion())
    if (result.status !== 'applied') throw new Error('refused')
    const [n1] = result.newDayIds
    expect((await db.outbox.get('days:d1'))!.data.lodging_id).toBeUndefined()
    const order = (await syncAll()).flat()
    // day 1 is not re-pointed (the old lodging keeps it); day 2 leaves the old lodging for the fresh copy BEFORE a new day is
    // inserted between them (the server rejects a create that splits a lodging's days), then the new last day is created with the copy
    const lodgingPushes = order.filter((k) => k.startsWith('lodgings:'))
    expect(lodgingPushes).toHaveLength(2)
    expect(lodgingPushes).toContain('lodgings:L1')
    expect(lodgingPushes.filter((k) => k.endsWith(':create'))).toHaveLength(1)
    expect(indexOf(order, 'days:d2')).toBeLessThan(indexOf(order, `days:${n1}:create`))
    expect(await db.outbox.count()).toBe(0)
  })

  /** Apply a split, sync it, undo it and return the pushes of the undo (each in the server's apply order). */
  async function undoPushes(gate?: { push: number; release: Promise<void>; reached: () => void }) {
    await seed(['d1', 'd2'])
    const result = await writeSplitDrive(db, T1, 'd1', suggestion())
    if (result.status !== 'applied') throw new Error('refused')
    await syncAll()
    expect(await readSplitUndoState(db, 'd1')).toBe('available')
    expect(await writeUndoSplitDrive(db, 'd1')).toBe(true)
    if (!gate) return { pushes: await syncAll(), newDay: result.newDayIds[0] }
    // The answer to one push is held back by hand: the engine must send nothing else until it arrives.
    const sent: string[][] = []
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return Response.json(pullBody())
      const body = JSON.parse(init.body as string) as { changes: { table: string; id: string; deleted?: boolean; base_version: number | null }[] }
      sent.push(body.changes.map((c) => `${c.table}:${c.id}${c.deleted ? ':delete' : ''}`))
      if (sent.length === gate.push + 1) {
        gate.reached()
        await gate.release
      }
      return Response.json({
        results: body.changes.map((c) => ({ table: c.table, id: c.id, status: 'applied', row: { id: c.id, version: ((c.base_version as number | null) ?? 0) + 1, deleted_at: c.deleted ? NOW : null } })),
      })
    })
    return { pushes: sent, newDay: result.newDayIds[0] }
  }

  /** The index of the first push that holds this exact row (`table:id`), whatever its suffix (:delete, :create). */
  const pushOf = (pushes: string[][], key: string) => pushes.findIndex((p) => p.some((k) => k === key || k.startsWith(`${key}:`)))

  function expectUndoSteps(pushes: string[][], n1: string) {
    const at = (key: string) => pushOf(pushes, key)
    // no stop is lost with a deleted day: the stops move back in an earlier push
    expect(at('stops:b')).toBeGreaterThan(-1)
    expect(at('stops:b')).toBeLessThan(at(`days:${n1}`))
    expect(at('stops:c')).toBeLessThan(at(`days:${n1}`))
    // day 2 moves back (and takes the old lodging) only after the new day is gone; the lodging deletes come last (a deleted lodging bumps its days)
    expect(at('days:d2')).toBeGreaterThan(at(`days:${n1}`))
    const lodgingDelete = pushes.findIndex((p) => p.some((k) => k.startsWith('lodgings:') && k.endsWith(':delete')))
    expect(lodgingDelete).toBeGreaterThan(at('days:d2'))
  }

  it('pushes the Undo in steps: stops back, then the day deletes and lodging restore, then the lodging deletes', async () => {
    const { pushes, newDay } = await undoPushes()
    expectUndoSteps(pushes, newDay)
    expect(await db.outbox.count()).toBe(0)
  })

  it('keeps the Undo steps apart when a new row id starts like an existing one (ids are random, so prefixes collide)', async () => {
    let i = 0
    const uuid = vi.spyOn(crypto, 'randomUUID').mockImplementation(() => `d2${String((i += 1)).padStart(6, '0')}-0000-4000-8000-000000000000`)
    try {
      const { pushes, newDay } = await undoPushes()
      expect(newDay.startsWith('d2')).toBe(true)
      expectUndoSteps(pushes, newDay)
    } finally {
      uuid.mockRestore()
    }
    expect(await db.outbox.count()).toBe(0)
  })

  it('sends nothing of the Undo past a step whose answer is still on its way, then continues in order', async () => {
    let reached!: () => void
    const waiting = new Promise<void>((r) => (reached = r))
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const { pushes, newDay } = await undoPushes({ push: 0, release: gate, reached })
    const done = engine.syncNow()
    await waiting
    expect(pushes).toHaveLength(1) // only the stops step went out; the day deletes wait for its answer
    expect(pushes[0].some((k) => k.startsWith('days:') || (k.startsWith('lodgings:') && k.endsWith(':delete')))).toBe(false)
    release()
    await done
    expectUndoSteps(pushes, newDay)
  })

  it('holds an entry marked "after" until the entries it waits for are acknowledged, then pushes it in the next round', async () => {
    await seed([])
    await enqueueChange(db, 'stops', 'a', { notes: 'x' })
    await enqueueChange(db, 'days', 'd3', { title: 'y' })
    await db.outbox.update('days:d3', { after: ['stops:a'] })
    const pushes = await syncAll()
    expect(pushes).toEqual([['stops:a'], ['days:d3']])
  })

  describe('a rejected predecessor of an "after" entry', () => {
    async function rejectStopA() {
      const pushes: string[][] = []
      route({
        post: (body) => {
          pushes.push(body.changes.map((c) => `${c.table}:${c.id}`))
          return Response.json({
            results: body.changes.map((c) =>
              c.id === 'a'
                ? { table: c.table, id: c.id, status: 'rejected', code: 'forbidden' }
                : { table: c.table, id: c.id, status: 'applied', row: { id: c.id, version: 2, deleted_at: null } },
            ),
          })
        },
      })
      for (let i = 0; i < 4; i++) await engine.syncNow()
      return pushes
    }
    async function queue() {
      await seed([])
      await enqueueChange(db, 'stops', 'a', { kind: 'sight' })
      await enqueueChange(db, 'days', 'd3', { title: 'y' })
      await db.outbox.update('days:d3', { after: ['stops:a'] })
      await enqueueChange(db, 'days', 'd4', { title: 'z' })
      await db.outbox.update('days:d4', { after: ['days:d3'] })
      await enqueueChange(db, 'days', 'd5', { title: 'free' })
    }

    it('holds the dependent (and its dependents) as quarantined instead of pushing it, while unrelated entries sync', async () => {
      await queue()
      const pushes = await rejectStopA()
      const flat = pushes.flat()
      expect(flat).not.toContain('days:d3')
      expect(flat).not.toContain('days:d4')
      expect(flat).toContain('days:d5')
      const left = await db.outbox.toArray()
      expect(left.map((e) => e.key).sort()).toEqual(['days:d3', 'days:d4'])
      expect(left.every((e) => e.quarantined)).toBe(true)
    })

    it('keeps the dependents held after a reload (new engine on the same database)', async () => {
      await queue()
      await rejectStopA()
      engine.stop()
      engine = createSyncEngine(db)
      const pushes: string[][] = []
      route({
        post: (body) => {
          pushes.push(body.changes.map((c) => `${c.table}:${c.id}`))
          return Response.json({ results: body.changes.map((c) => ({ table: c.table, id: c.id, status: 'applied', row: { id: c.id, version: 2, deleted_at: null } })) })
        },
      })
      for (let i = 0; i < 3; i++) await engine.syncNow()
      expect(pushes.flat()).toEqual([])
      const left = await db.outbox.toArray()
      expect(left.map((e) => e.key).sort()).toEqual(['days:d3', 'days:d4'])
      expect(left.every((e) => e.quarantined)).toBe(true)
    })

    it('discarding a held dependent restores its local row; the second-level dependent stays held and visible', async () => {
      await queue()
      const before = (await db.outbox.get('days:d3'))!.before
      await rejectStopA()
      expect((await db.days.get('d3'))?.title).toBe('y')
      await engine.discardChange('days:d3')
      expect(await db.outbox.get('days:d3')).toBeUndefined()
      expect(await db.days.get('d3')).toEqual(before)
      const d4 = await db.outbox.get('days:d4')
      expect(d4?.quarantined).toBe(true)
    })

    it('a held delete stays held when the user edits the row again; a held field update is released by that edit', async () => {
      await seed([])
      await enqueueChange(db, 'stops', 'a', { kind: 'sight' })
      await enqueueChange(db, 'days', 'd3', {}, { deleted: true })
      await db.outbox.update('days:d3', { after: ['stops:a'] })
      await enqueueChange(db, 'days', 'd2', { title: 'u' })
      await db.outbox.update('days:d2', { after: ['stops:a'] })
      await rejectStopA()
      expect((await db.outbox.get('days:d3'))?.quarantined).toBe(true)
      expect((await db.outbox.get('days:d2'))?.quarantined).toBe(true)
      await enqueueChange(db, 'days', 'd3', { title: 'again' })
      await enqueueChange(db, 'days', 'd2', { title: 'again' })
      expect((await db.outbox.get('days:d3'))?.quarantined).toBe(true) // a delete needs the user's explicit action (discard)
      const d2 = await db.outbox.get('days:d2')
      expect(d2?.quarantined).toBeUndefined() // the user's own decision to push their edit
      expect(d2?.after).toBeUndefined() // the predecessor is gone: no stale wait
    })

    it('a held delete edited twice, and again after a reload, stays held and is never pushed', async () => {
      await seed([])
      await enqueueChange(db, 'stops', 'a', { kind: 'sight' })
      await enqueueChange(db, 'days', 'd3', {}, { deleted: true })
      await db.outbox.update('days:d3', { after: ['stops:a'] })
      await rejectStopA()
      await enqueueChange(db, 'days', 'd3', { title: 'one' })
      await enqueueChange(db, 'days', 'd3', { title: 'two' })
      engine.stop()
      engine = createSyncEngine(db)
      await enqueueChange(db, 'days', 'd3', { title: 'three' })
      const pushes: string[][] = []
      route({
        post: (body) => {
          pushes.push(body.changes.map((c) => `${c.table}:${c.id}`))
          return Response.json({ results: body.changes.map((c) => ({ table: c.table, id: c.id, status: 'applied', row: { id: c.id, version: 2, deleted_at: null } })) })
        },
      })
      for (let i = 0; i < 3; i++) await engine.syncNow()
      expect(pushes.flat()).not.toContain('days:d3')
      expect((await db.outbox.get('days:d3'))?.quarantined).toBe(true)
    })

    it('a held field update that the user turns into a delete stays held', async () => {
      await seed([])
      await enqueueChange(db, 'stops', 'a', { kind: 'sight' })
      await enqueueChange(db, 'days', 'd2', { title: 'u' })
      await db.outbox.update('days:d2', { after: ['stops:a'] })
      await rejectStopA()
      await enqueueChange(db, 'days', 'd2', {}, { deleted: true })
      expect((await db.outbox.get('days:d2'))?.quarantined).toBe(true)
    })

    it('a delete refused three times by the server itself (after already acknowledged) is not held behind a refused step and an edit releases it', async () => {
      await seed([])
      await enqueueChange(db, 'stops', 'a', { kind: 'sight' })
      await enqueueChange(db, 'days', 'd3', {}, { deleted: true })
      await db.outbox.update('days:d3', { after: ['stops:a'] })
      route({
        post: (body) =>
          body.changes.some((c) => c.id === 'd3')
            ? new Response('bad', { status: 422 })
            : Response.json({ results: body.changes.map((c) => ({ table: c.table, id: c.id, status: 'applied', row: { id: c.id, version: 2, deleted_at: null } })) }),
      })
      for (let i = 0; i < 6; i++) await engine.syncNow()
      const refused = await db.outbox.get('days:d3')
      expect(refused?.quarantined).toBe(true)
      expect(refused?.after).toEqual(['stops:a'])
      expect(isHeldDeletion(refused!)).toBe(false)
      await enqueueChange(db, 'days', 'd3', { title: 'again' })
      expect((await db.outbox.get('days:d3'))?.quarantined).toBeUndefined()
    })

    it('an entry stored without the marker (older version) that is quarantined with after counts as held and stays held on edit', async () => {
      await seed([])
      await db.outbox.put({ key: 'days:d3', table: 'days', id: 'd3', base_version: 1, deleted: true, data: {}, rev: 1, quarantined: true, failures: 3, after: ['stops:gone'] })
      expect(isHeldDeletion((await db.outbox.get('days:d3'))!)).toBe(true)
      await enqueueChange(db, 'days', 'd3', { title: 'again' })
      expect((await db.outbox.get('days:d3'))?.quarantined).toBe(true)
    })

    it('a delete already quarantined by its own refusals becomes held when its predecessor is refused later, stays held on edit, is never pushed and is cleared by discard', async () => {
      // Seeded: through the engine a waiting entry is not pushed, so it cannot collect its own refusals first.
      await seed([])
      await enqueueChange(db, 'stops', 'a', { kind: 'sight' })
      await enqueueChange(db, 'days', 'd3', {}, { deleted: true })
      await db.outbox.update('days:d3', { after: ['stops:a'], quarantined: true, failures: 3, heldByRefusal: false })
      expect(isHeldDeletion((await db.outbox.get('days:d3'))!)).toBe(false)
      const pushes = await rejectStopA()
      const d3 = await db.outbox.get('days:d3')
      expect(d3?.heldByRefusal).toBe(true)
      expect(isHeldDeletion(d3!)).toBe(true)
      await enqueueChange(db, 'days', 'd3', { title: 'again' })
      expect((await db.outbox.get('days:d3'))?.quarantined).toBe(true)
      for (let i = 0; i < 3; i++) await engine.syncNow()
      expect(pushes.flat()).not.toContain('days:d3')
      await engine.discardChange('days:d3')
      expect(await db.outbox.get('days:d3')).toBeUndefined()
    })

    it('a delete quarantined only by repeated 4xx (no after) is still released by an edit', async () => {
      await seed([])
      await enqueueChange(db, 'days', 'd3', {}, { deleted: true })
      route({ post: () => new Response('bad', { status: 422 }) })
      for (let i = 0; i < 4; i++) await engine.syncNow()
      expect((await db.outbox.get('days:d3'))?.quarantined).toBe(true)
      await enqueueChange(db, 'days', 'd3', { title: 'again' })
      expect((await db.outbox.get('days:d3'))?.quarantined).toBeUndefined()
    })

    it('holds the dependents when the user takes theirs on a conflicted predecessor, and releases them after mine', async () => {
      await queue()
      await db.outbox.update('stops:a', { conflict: { row: { ...(await db.stops.get('a'))!, version: 7 } } })
      await engine.resolveConflict('stops:a', 'theirs')
      expect(await db.outbox.get('stops:a')).toBeUndefined()
      expect((await db.outbox.get('days:d3'))?.quarantined).toBe(true)
      expect((await db.outbox.get('days:d4'))?.quarantined).toBe(true)
    })

    it('keeps the dependent queued after mine on a conflicted predecessor and pushes it once the predecessor is acknowledged', async () => {
      await queue()
      await db.outbox.update('stops:a', { conflict: { row: { ...(await db.stops.get('a'))!, version: 7 } } })
      const pushes: string[][] = []
      route({
        post: (body) => {
          pushes.push(body.changes.map((c) => `${c.table}:${c.id}`))
          return Response.json({ results: body.changes.map((c) => ({ table: c.table, id: c.id, status: 'applied', row: { id: c.id, version: 9, deleted_at: null } })) })
        },
      })
      await engine.resolveConflict('stops:a', 'mine')
      for (let i = 0; i < 4; i++) await engine.syncNow()
      const flat = pushes.flat()
      expect(flat.indexOf('stops:a')).toBeGreaterThan(-1)
      expect(flat.indexOf('days:d3')).toBeGreaterThan(flat.indexOf('stops:a'))
      expect(await db.outbox.count()).toBe(0)
    })

    it('does not hold dependents while a predecessor edited during its push is still queued, and pushes them after it succeeds', async () => {
      await queue()
      let first = true
      const pushes: string[][] = []
      route({
        post: async (body) => {
          pushes.push(body.changes.map((c) => `${c.table}:${c.id}`))
          if (first && body.changes.some((c) => c.id === 'a')) {
            first = false
            await enqueueChange(db, 'stops', 'a', { notes: 'edited meanwhile' })
            return Response.json({ results: body.changes.map((c) => (c.id === 'a' ? { table: c.table, id: c.id, status: 'rejected', code: 'forbidden' } : { table: c.table, id: c.id, status: 'applied', row: { id: c.id, version: 2, deleted_at: null } })) })
          }
          return Response.json({ results: body.changes.map((c) => ({ table: c.table, id: c.id, status: 'applied', row: { id: c.id, version: 3, deleted_at: null } })) })
        },
      })
      for (let i = 0; i < 5; i++) await engine.syncNow()
      const flat = pushes.flat()
      expect(flat).toContain('days:d3')
      expect(flat).toContain('days:d4')
      expect(await db.outbox.count()).toBe(0)
    })

    it('holds nothing flagged while a predecessor quarantined by repeated 4xx is still queued, and releases the dependents once it is fixed and acknowledged', async () => {
      await queue()
      const pushes: string[][] = []
      let bad = true
      route({
        post: (body) => {
          pushes.push(body.changes.map((c) => `${c.table}:${c.id}`))
          if (bad && body.changes.some((c) => c.id === 'a')) return new Response('bad', { status: 422 })
          return Response.json({ results: body.changes.map((c) => ({ table: c.table, id: c.id, status: 'applied', row: { id: c.id, version: 3, deleted_at: null } })) })
        },
      })
      for (let i = 0; i < 4; i++) await engine.syncNow()
      expect((await db.outbox.get('stops:a'))?.quarantined).toBe(true)
      expect(pushes.flat()).not.toContain('days:d3')
      expect(pushes.flat()).not.toContain('days:d4')
      expect(pushes.flat()).toContain('days:d5')
      bad = false
      await enqueueChange(db, 'stops', 'a', { notes: 'fixed' })
      for (let i = 0; i < 4; i++) await engine.syncNow()
      expect(pushes.flat()).toContain('days:d3')
      expect(pushes.flat()).toContain('days:d4')
      expect(await db.outbox.count()).toBe(0)
    })

    it('discarding a quarantined predecessor holds its dependents instead of releasing them', async () => {
      await queue()
      route({ post: () => new Response('bad', { status: 422 }) })
      for (let i = 0; i < 4; i++) await engine.syncNow()
      await engine.discardChange('stops:a')
      expect(await db.outbox.get('stops:a')).toBeUndefined()
      expect((await db.outbox.get('days:d3'))?.quarantined).toBe(true)
    })
  })

  it('retries a new day delete once on the server version when our own stop move bumped it', async () => {
    await seed(['d1'])
    const result = await writeSplitDrive(db, T1, 'd1', suggestion())
    if (result.status !== 'applied') throw new Error('refused')
    const [n1] = result.newDayIds
    await syncAll()
    await writeUndoSplitDrive(db, 'd1')
    const pushes = await syncAll({ key: `days:${n1}`, version: 9 })
    const deletes = pushes.flat().filter((k) => k === `days:${n1}:delete`)
    expect(deletes.length).toBe(2)
    expect((await db.outbox.toArray()).filter((e) => e.conflict)).toEqual([])
    expect(await db.outbox.count()).toBe(0)
  })

  it('keeps a real conflict when somebody else changed the new day (title, not our own effects)', async () => {
    await seed(['d1'])
    const result = await writeSplitDrive(db, T1, 'd1', suggestion())
    if (result.status !== 'applied') throw new Error('refused')
    const [n1] = result.newDayIds
    await syncAll()
    await writeUndoSplitDrive(db, 'd1')
    const row = { ...(await db.days.get(n1))!, title: 'Theirs' }
    // the server's row carries a foreign title: the delete must not silently tombstone it
    const local = row
    route({
      post: (body) =>
        Response.json({
          results: body.changes.map((c) =>
            c.id === n1
              ? { table: c.table, id: c.id, status: 'conflict', row: { ...local, version: 9, deleted_at: null } }
              : { table: c.table, id: c.id, status: 'applied', row: { id: c.id, version: 5, deleted_at: c.deleted ? NOW : null } },
          ),
        }),
    })
    await engine.syncNow()
    expect((await db.outbox.toArray()).filter((e) => e.conflict).map((e) => e.key)).toEqual([`days:${n1}`])
  })

  it('rebases a marked update once when only our own effects moved the server row, and keeps a foreign change a conflict', async () => {
    await seed([])
    const answer = (serverRow: Record<string, unknown>) => {
      let first = true
      route({
        post: (body) =>
          Response.json({
            results: body.changes.map((c) => {
              if (first) {
                first = false
                return { table: c.table, id: c.id, status: 'conflict', row: serverRow }
              }
              return { table: c.table, id: c.id, status: 'applied', row: { ...serverRow, version: 10 } }
            }),
          }),
      })
    }
    const d2 = (await db.days.get('d2'))!
    await enqueueChange(db, 'days', 'd2', { position: 0 })
    await db.outbox.update('days:d2', { rebaseOnConflict: true })
    answer({ ...d2, version: 7, position: 5, overnight_stop_id: 'x' }) // own effects only
    await engine.syncNow()
    expect(await db.outbox.get('days:d2')).toBeUndefined()

    await enqueueChange(db, 'days', 'd3', { position: 0 })
    await db.outbox.update('days:d3', { rebaseOnConflict: true })
    answer({ ...(await db.days.get('d3'))!, version: 7, title: 'Theirs' }) // a foreign edit
    await engine.syncNow()
    expect((await db.outbox.get('days:d3'))!.conflict).toBeDefined()
  })

  it('keeps a foreign overnight_stop_id change a conflict when the entry itself writes that column', async () => {
    await seed([])
    const before = (await db.days.get('d2'))!
    await enqueueChange(db, 'days', 'd2', { position: 0, overnight_stop_id: null })
    await db.outbox.update('days:d2', { rebaseOnConflict: true })
    let first = true
    route({
      post: (body) =>
        Response.json({
          results: body.changes.map((c) => {
            const row = { ...before, version: 7, overnight_stop_id: 'theirs' }
            if (!first) return { table: c.table, id: c.id, status: 'applied', row: { ...row, version: 10 } }
            first = false
            return { table: c.table, id: c.id, status: 'conflict', row }
          }),
        }),
    })
    await engine.syncNow()
    expect((await db.outbox.get('days:d2'))!.conflict).toBeDefined()
  })

  it('does not rebase a delete of a day that was not marked (a real conflict stays one)', async () => {
    await seed([])
    await writeSplitDrive(db, T1, 'd1', suggestion())
    await syncAll()
    const { writeDeleteDay } = await import('../../features/trips/local')
    await writeDeleteDay(db, 'd3')
    await syncAll({ key: 'days:d3', version: 9 })
    expect((await db.outbox.toArray()).filter((e) => e.conflict).map((e) => e.key)).toEqual(['days:d3'])
  })
})

describe('two tabs on one database', () => {
  const E1 = '00000000-0000-4000-8000-0000000000e1'
  const KEY = `expenses:${E1}`
  type Change = { table: string; id: string; base_version: number | null; deleted: boolean; data: Record<string, unknown> }

  let db2: RumboDb
  let tabs: SyncEngine[]
  /** Every POST as it arrives; `answer(i)` releases the i-th response. */
  let posts: { changes: Change[]; answer: () => void }[]
  let server: Map<string, Record<string, unknown> & { version: number }>

  /** A small server: creates are idempotent, updates and deletes check the version. */
  function apply(c: Change) {
    const key = `${c.table}:${c.id}`
    let row = server.get(key)
    const result = (status: string) => ({ table: c.table, id: c.id, status, row: row ? { ...row } : null })
    if (!row) {
      if (c.base_version !== null) return result('rejected')
      row = { id: c.id, version: 1, deleted_at: null, ...c.data }
      server.set(key, row)
      return result('applied')
    }
    if (c.base_version === null) return result('applied')
    const changed = c.deleted ? !row.deleted_at : Object.entries(c.data).some(([k, v]) => row![k] !== v)
    if (!changed) return result('applied')
    if (row.version !== c.base_version) return result('conflict')
    Object.assign(row, c.deleted ? { deleted_at: NOW } : c.data, { version: row.version + 1 })
    return result('applied')
  }

  beforeEach(async () => {
    db2 = new RumboDb(`test-${n}`)
    await db2.open()
    tabs = [engine, createSyncEngine(db2)]
    posts = []
    server = new Map()
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return Promise.resolve(Response.json(pullBody()))
      const changes = (JSON.parse(init.body as string) as { changes: Change[] }).changes
      const results = changes.map(apply)
      return new Promise<Response>((resolve) => {
        posts.push({ changes, answer: () => resolve(Response.json({ results })) })
      })
    })
  })
  afterEach(() => db2.close())

  const posted = (count: number) => vi.waitFor(() => expect(posts.length).toBe(count))
  /** Answers every further push until both runs are over. */
  async function drain(runs: Promise<unknown>[]) {
    let done = false
    const all = Promise.all(runs).then(() => (done = true))
    await vi.waitFor(() => {
      posts.forEach((p) => p.answer())
      expect(done).toBe(true)
    })
    await all
  }
  const deletes = () => posts.flatMap((p) => p.changes).filter((c) => c.deleted)

  const createExpense = () => enqueueChange(db, 'expenses', E1, { trip_id: T1, note: 'first' })

  it('queues no delete when both tabs push the same create, and the row stays live', async () => {
    await createExpense()
    const runs = tabs.map((t) => t.syncNow())
    await posted(2)
    posts[0].answer()
    await vi.waitFor(async () => expect(await db.outbox.count()).toBe(0))
    posts[1].answer()
    await drain(runs)
    expect(deletes()).toEqual([])
    expect(await db.outbox.count()).toBe(0)
    expect(server.get(KEY)!.deleted_at).toBeNull()
    expect((await db.expenses.get(E1))?.deleted_at).toBeFalsy()
  })

  it('keeps an edit made between the two answers and sends it to the server', async () => {
    server.set(KEY, { id: E1, version: 1, deleted_at: null, trip_id: T1, note: 'old' })
    await db.expenses.put({ ...server.get(KEY)! } as never)
    await enqueueChange(db, 'expenses', E1, { note: 'first' })
    const runs = tabs.map((t) => t.syncNow())
    await posted(2)
    posts[0].answer()
    await vi.waitFor(async () => expect(await db.outbox.count()).toBe(0))
    await enqueueChange(db, 'expenses', E1, { note: 'SECOND' })
    posts[1].answer()
    await drain(runs)
    await drain([tabs[0].syncNow()])
    expect((await db.expenses.get(E1))?.note).toBe('SECOND')
    expect(server.get(KEY)!.note).toBe('SECOND')
    expect(await db.outbox.count()).toBe(0)
  })

  it('deletes on the server a create whose answer was lost and that the user then deleted', async () => {
    await createExpense()
    let lost = true
    const original = fetchMock.getMockImplementation() as (url: string, init?: RequestInit) => Promise<Response>
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && lost) {
        lost = false
        const changes = (JSON.parse(init.body as string) as { changes: Change[] }).changes
        changes.map(apply) // the server applied it, the answer never arrives
        return Promise.reject(new TypeError('network'))
      }
      return original(url, init)
    })
    await tabs[0].syncNow().catch(() => undefined)
    expect(server.get(KEY)!.deleted_at).toBeNull()
    await enqueueChange(db, 'expenses', E1, {}, { deleted: true })
    await drain([tabs[0].syncNow()])
    expect(server.get(KEY)!.deleted_at).toBeTruthy()
    expect(await db.outbox.count()).toBe(0)
    expect((await db.expenses.get(E1))?.deleted_at).toBeTruthy()
  })

  /** The first push is applied by the server but its answer never arrives; `resend` answers the next one (once; default and later pushes: the small server). */
  function loseFirstPost(resend?: (changes: Change[]) => Response) {
    let lost = true
    let resent = false
    const original = fetchMock.getMockImplementation() as (url: string, init?: RequestInit) => Promise<Response>
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const changes = (JSON.parse(init.body as string) as { changes: Change[] }).changes
        if (lost) {
          lost = false
          changes.map(apply)
          return Promise.reject(new TypeError('network'))
        }
        if (resend && !resent) {
          resent = true
          return Promise.resolve(resend(changes))
        }
      }
      return original(url, init)
    })
  }
  const answer = (changes: Change[], status: string, row: unknown, code?: string) =>
    Response.json({ results: changes.map((c) => ({ table: c.table, id: c.id, status, code, row })) })

  it('keeps the row when it is written again after the delete of a sent create, before the answer', async () => {
    await createExpense()
    loseFirstPost()
    await tabs[0].syncNow().catch(() => undefined)
    await enqueueChange(db, 'expenses', E1, {}, { deleted: true })
    await enqueueChange(db, 'expenses', E1, { note: 'again' })
    expect((await db.outbox.get(KEY))?.deleteOnArrival).toBeFalsy()
    await drain([tabs[0].syncNow()])
    expect(server.get(KEY)!.deleted_at).toBeNull()
    expect((await db.expenses.get(E1))?.deleted_at).toBeFalsy()
    expect(await db.outbox.count()).toBe(0)
  })

  it('forgets a create the server refused with a 4xx when the user deletes it', async () => {
    await createExpense()
    fetchMock.mockImplementation((_url: string, init?: RequestInit) =>
      Promise.resolve(init?.method === 'POST' ? Response.json({ detail: 'no' }, { status: 422 }) : Response.json(pullBody())),
    )
    await tabs[0].syncNow().catch(() => undefined)
    const entry = await db.outbox.get(KEY)
    expect(entry?.failures).toBe(1)
    expect(entry?.sent).toBeFalsy()
    await enqueueChange(db, 'expenses', E1, {}, { deleted: true })
    expect(await db.outbox.count()).toBe(0)
  })

  it('forgets a quarantined create when the user deletes it', async () => {
    await createExpense()
    const entry = (await db.outbox.get(KEY))!
    await db.outbox.put({ ...entry, sent: true, failures: 3, quarantined: true })
    await enqueueChange(db, 'expenses', E1, {}, { deleted: true })
    expect(await db.outbox.count()).toBe(0)
    expect(await db.expenses.get(E1)).toBeUndefined()
  })

  it('ends quietly when the resend of a deleted, sent create is refused', async () => {
    await createExpense()
    loseFirstPost((changes) => answer(changes, 'rejected', null, 'invalid'))
    await tabs[0].syncNow().catch(() => undefined)
    await enqueueChange(db, 'expenses', E1, {}, { deleted: true })
    await tabs[0].syncNow()
    expect(await db.outbox.count()).toBe(0)
    expect(await db.expenses.get(E1)).toBeUndefined()
    expect(getSyncErrors()).toEqual([])
  })

  it('deletes on the server when the resend of a deleted, sent create conflicts with a live row', async () => {
    await createExpense()
    loseFirstPost((changes) => answer(changes, 'conflict', { ...server.get(KEY)!, version: 2, note: 'other' }))
    await tabs[0].syncNow().catch(() => undefined)
    server.set(KEY, { ...server.get(KEY)!, version: 2, note: 'other' })
    await enqueueChange(db, 'expenses', E1, {}, { deleted: true })
    await drain([tabs[0].syncNow()])
    expect(server.get(KEY)!.deleted_at).toBeTruthy()
    expect(await db.outbox.count()).toBe(0)
    expect(getSyncErrors()).toEqual([])
  })

  it('deletes on the server when another member edited the row of a deleted, sent create', async () => {
    await createExpense()
    loseFirstPost()
    await tabs[0].syncNow().catch(() => undefined)
    server.set(KEY, { ...server.get(KEY)!, version: 2, note: 'other' })
    await enqueueChange(db, 'expenses', E1, {}, { deleted: true })
    await drain([tabs[0].syncNow()])
    expect(server.get(KEY)!.deleted_at).toBeTruthy()
    expect(await db.outbox.count()).toBe(0)
    expect((await db.expenses.get(E1))?.deleted_at).toBeTruthy()
  })

  it('simply forgets a create that was never sent when the user deletes it', async () => {
    await createExpense()
    await enqueueChange(db, 'expenses', E1, {}, { deleted: true })
    expect(await db.outbox.count()).toBe(0)
    await drain([tabs[0].syncNow()])
    expect(posts).toEqual([])
    expect(await db.expenses.get(E1)).toBeUndefined()
  })

  it('still deletes on the server when the user deletes while both creates are in flight', async () => {
    await createExpense()
    const runs = tabs.map((t) => t.syncNow())
    await posted(2)
    await enqueueChange(db, 'expenses', E1, {}, { deleted: true })
    posts[0].answer()
    posts[1].answer()
    await drain(runs)
    expect(server.get(KEY)!.deleted_at).toBeTruthy()
    expect(await db.outbox.count()).toBe(0)
  })

  it('deletes on the server a create removed from the queue with only a local tombstone left (private notes)', async () => {
    await createExpense()
    const run = engine.syncNow()
    await posted(1)
    await db.outbox.delete(KEY)
    await db.expenses.update(E1, { deleted_at: NOW })
    await drain([run])
    expect(server.get(KEY)!.deleted_at).toBeTruthy()
  })

  it('does not treat a queue entry that is merely gone as a delete', async () => {
    await createExpense()
    const run = engine.syncNow()
    await posted(1)
    await db.outbox.delete(KEY)
    await drain([run])
    expect(deletes()).toEqual([])
    expect(await db.outbox.count()).toBe(0)
  })

  it('a create deleted and made again while in flight keeps the newer content', async () => {
    await createExpense()
    const run = engine.syncNow()
    await posted(1)
    await enqueueChange(db, 'expenses', E1, {}, { deleted: true })
    await enqueueChange(db, 'expenses', E1, { trip_id: T1, note: 'again' })
    await drain([run])
    await drain([engine.syncNow()])
    expect(deletes()).toEqual([])
    expect(server.get(KEY)).toMatchObject({ note: 'again', deleted_at: null })
  })

  it('keeps a trip another tab acknowledged between a pull request and its apply, with its queued changes', async () => {
    const answers: (() => void)[] = []
    let gets = 0
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') {
        gets += 1
        if (gets === 1) {
          // The request goes out before the trip exists on the server; its answer arrives late.
          return new Promise<Response>((resolve) => answers.push(() => resolve(Response.json(pullBody({ memberships: [] })))))
        }
        return Promise.resolve(Response.json(pullBody()))
      }
      const changes = (JSON.parse(init.body as string) as { changes: Change[] }).changes
      const results = changes.map(apply)
      return new Promise<Response>((resolve) => {
        posts.push({ changes, answer: () => resolve(Response.json({ results })) })
      })
    })
    await db.expenses.put({ id: E1, version: 1, trip_id: T1, note: 'old', deleted_at: null } as never)
    const slowPull = tabs[1].syncNow()
    await vi.waitFor(() => expect(answers.length).toBe(1))
    await enqueueChange(db, 'trips', T1, { title: 'Coast' })
    const push = tabs[0].syncNow()
    await posted(1)
    posts[0].answer()
    await push
    expect(await db.outbox.count()).toBe(0)
    await enqueueChange(db, 'expenses', E1, { note: 'edited' })
    answers[0]()
    await slowPull
    expect(await db.trips.get(T1)).toBeTruthy()
    expect((await db.expenses.get(E1))?.note).toBe('edited')
    expect(await db.outbox.get(KEY)).toBeTruthy()
  })

  it('keeps a trip whose create was queued at the request and acknowledged before the apply', async () => {
    let release: () => void = () => undefined
    fetchMock.mockImplementation(
      () => new Promise<Response>((resolve) => (release = () => resolve(Response.json(pullBody({ memberships: [] }))))),
    )
    await enqueueChange(db, 'trips', T1, { title: 'Coast' })
    await db.outbox.update(`trips:${T1}`, { quarantined: true }) // not pushed by this run
    const slowPull = tabs[1].syncNow()
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled())
    await db.outbox.delete(`trips:${T1}`) // another tab got the acknowledgement
    release()
    await slowPull
    expect(await db.trips.get(T1)).toBeTruthy()
  })

  it('still removes a trip that left the memberships when nothing was acknowledged meanwhile', async () => {
    await db.trips.put(tripRow() as never)
    await db.expenses.put({ id: E1, version: 1, trip_id: T1, note: 'old', deleted_at: null } as never)
    fetchMock.mockImplementation(() => Promise.resolve(Response.json(pullBody({ memberships: [] }))))
    await tabs[1].syncNow()
    expect(await db.trips.get(T1)).toBeUndefined()
    expect(await db.expenses.get(E1)).toBeUndefined()
  })

  it('discarding a never-confirmed create sets the forgotten marker for a tab that has it in flight', async () => {
    await createExpense()
    const entry = (await db.outbox.get(KEY))!
    await db.outbox.update(KEY, { quarantined: true })
    await tabs[0].discardChange(KEY)
    expect(await db.expenses.get(E1)).toBeUndefined()
    expect(await db.getMeta(forgottenKey(entry))).toBe(true)
  })

  it('removes the forgotten markers after a run that leaves nothing pending', async () => {
    await db.setMeta('forgotten:abc', true)
    await db.setMeta('keep-me', 1)
    await drain([tabs[0].syncNow()])
    expect(await db.getMeta('forgotten:abc')).toBeUndefined()
    expect(await db.getMeta('keep-me')).toBe(1)
  })

  it('keeps the forgotten markers while a change is still pending', async () => {
    await db.setMeta('forgotten:abc', true)
    await createExpense()
    await db.outbox.update(KEY, { quarantined: true })
    await drain([tabs[0].syncNow()])
    expect(await db.getMeta('forgotten:abc')).toBe(true)
  })

  describe('with Web Locks', () => {
    /** The exclusive-lock part of the LockManager API: queueing, abort signal and steal. */
    class FakeLocks {
      holder: ((reason: unknown) => void) | null = null
      private queue: (() => void)[] = []
      request(_name: string, options: { signal?: AbortSignal; steal?: boolean }, callback: () => Promise<unknown>) {
        return new Promise<unknown>((resolve, reject) => {
          const grant = () => {
            this.holder = reject
            const release = () => {
              if (this.holder !== reject) return
              this.holder = null
              this.queue.shift()?.()
            }
            callback().then(
              (value) => (release(), resolve(value)),
              (error) => (release(), reject(error)),
            )
          }
          if (options.steal) {
            this.holder?.(new DOMException('stolen', 'AbortError'))
            grant()
          } else if (!this.holder) grant()
          else {
            this.queue.push(grant)
            options.signal?.addEventListener('abort', () => {
              this.queue = this.queue.filter((g) => g !== grant)
              reject(new DOMException('aborted', 'AbortError'))
            })
          }
        })
      }
    }
    let locks: FakeLocks

    beforeEach(() => {
      locks = new FakeLocks()
      Object.defineProperty(navigator, 'locks', { configurable: true, value: locks })
    })
    afterEach(() => {
      delete (navigator as { locks?: unknown }).locks
    })

    const settle = () => new Promise((r) => setTimeout(r, 50))

    it('lets one tab push at a time; the other then syncs and ends up current', async () => {
      await createExpense()
      const first = tabs[0].syncNow()
      const second = tabs[1].syncNow()
      await posted(1)
      await settle()
      expect(posts).toHaveLength(1)
      posts[0].answer()
      expect(await first).toBe('ok')
      expect(await second).toBe('ok')
      expect(posts).toHaveLength(1)
      expect(tabs[1].lastCompletedAt()).not.toBeNull()
      expect((await db2.expenses.get(E1))?.version).toBe(1)
    })

    it('takes over from a tab that holds the lock for too long (frozen)', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      void locks.request('rumbo-sync:test-' + n, {}, () => new Promise(() => undefined)).catch(() => undefined)
      await createExpense()
      const run = tabs[1].syncNow()
      await vi.advanceTimersByTimeAsync(30_000)
      vi.useRealTimers()
      await drain([run])
      expect(await run).toBe('ok')
      expect(server.get(KEY)).toBeDefined()
    })

    it('stop() does not wait for another tab to release the lock', async () => {
      void locks.request('rumbo-sync:test-' + n, {}, () => new Promise(() => undefined)).catch(() => undefined)
      await createExpense()
      const run = tabs[1].syncNow()
      await settle()
      await tabs[1].stop()
      expect(await run).toBe('stopped')
      expect(posts).toHaveLength(0)
    })

    it('syncs without the lock when the browser refuses it', async () => {
      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        value: { request: () => Promise.reject(new DOMException('no', 'SecurityError')) },
      })
      await createExpense()
      const run = engine.syncNow()
      await drain([run])
      expect(await run).toBe('ok')
      expect(server.get(KEY)).toBeDefined()
    })
  })
})

describe('a refused undo', () => {
  const stop = (id: string, position: number) => ({ id, day_id: D1, version: 1, position, place_id: 'p', deleted_at: null })

  it('brings back everything the undo removed, in order, and remembers the refusal', async () => {
    await db.trips.put(tripRow() as never)
    await db.memberships.put({ trip_id: T1, role: 'owner' })
    await db.days.put({ id: D1, trip_id: T1, version: 1, deleted_at: null } as never)
    await db.days.put({ id: 'd2', trip_id: T1, version: 1, position: 1, deleted_at: null } as never)
    await db.stays.put({ id: 'y1', trip_id: T1, version: 2, nights: 2, deleted_at: null } as never)
    await db.stops.bulkPut([stop('a', 0), stop('b', 1), stop('c', 2)] as never)
    const undo_with = ['stays:y1', 'days:d2', 'stops:b']
    await enqueueChange(db, 'stays', 'y1', { nights: 1 }, { undo: 'm1' })
    await enqueueChange(db, 'days', 'd2', { undo_with }, { deleted: true, undo: 'm1' })
    await enqueueChange(db, 'stops', 'b', { undo_with }, { deleted: true, undo: 'm1' })
    await db.stops.update('c', { position: 1 }) // the optimistic renumbering of the undo
    route({
      post: ({ changes }) =>
        Response.json({ results: changes.map((c) => ({ table: c.table, id: c.id, status: 'rejected', code: 'undo_has_content' })) }, { status: 409 }),
    })
    await engine.syncNow()
    expect((await db.days.get('d2'))?.deleted_at).toBeNull()
    expect((await db.stays.get('y1'))?.nights).toBe(2)
    const stops = await db.stops.orderBy('id').toArray()
    expect(stops.map((s) => [s.id, s.position, s.deleted_at])).toEqual([['a', 0, null], ['b', 1, null], ['c', 2, null]])
    expect(await db.outbox.count()).toBe(0)
    expect(await db.getMeta(undoRefusedKey('days:d2'))).toBe(true)
    expect(getSyncErrors().map((e) => e.code)).toEqual(['undo_has_content', 'undo_has_content', 'undo_has_content'])
  })

  it.each(['forbidden', 'not_found'])('marks the undo as refused when the server answers %s, and brings the rows back', async (code) => {
    await db.trips.put(tripRow() as never)
    await db.memberships.put({ trip_id: T1, role: 'owner' })
    await db.stays.put({ id: 'y1', trip_id: T1, version: 2, nights: 2, deleted_at: null } as never)
    await enqueueChange(db, 'stays', 'y1', { nights: 1 }, { undo: 'm1' })
    route({
      post: ({ changes }) => Response.json({ results: changes.map((c) => ({ table: c.table, id: c.id, status: 'rejected', code })) }, { status: 409 }),
    })
    await engine.syncNow()
    expect((await db.stays.get('y1'))?.nights).toBe(2)
    expect(await db.outbox.count()).toBe(0)
    expect(await db.getMeta(undoRefusedGroupKey('m1'))).toBe(code)
    expect(getSyncErrors().map((e) => e.code)).toEqual([code])
  })

  it("brings back a split-drive day the server refuses to delete, holds the lodging delete behind it and reports the split code", async () => {
    await db.trips.put(tripRow() as never)
    await db.memberships.put({ trip_id: T1, role: "owner" })
    await db.days.put({ id: "n1", trip_id: T1, version: 3, position: 1, deleted_at: null } as never)
    await db.lodgings.put({ id: "L2", trip_id: T1, version: 2, deleted_at: null } as never)
    await enqueueChange(db, "days", "n1", { undo_guard: true }, { deleted: true })
    await enqueueChange(db, "lodgings", "L2", {}, { deleted: true })
    await db.outbox.update("lodgings:L2", { after: ["days:n1"] })
    const sent: string[] = []
    route({
      post: ({ changes }) => {
        sent.push(...changes.map((c) => `${c.table}:${c.id}`))
        return Response.json({ results: changes.map((c) => ({ table: c.table, id: c.id, status: "rejected", code: "split_undo_has_content" })) }, { status: 409 })
      },
    })
    await engine.syncNow()
    expect(sent).toEqual(["days:n1"])
    expect((await db.days.get("n1"))?.deleted_at).toBeNull()
    expect(await db.outbox.get("days:n1")).toBeUndefined()
    expect(await db.outbox.get("lodgings:L2")).toMatchObject({ quarantined: true, deleted: true })
    expect(getSyncErrors().map((e) => e.code)).toEqual(["split_undo_has_content"])
  })
})

describe('the entries of one undo', () => {
  type Change = { table: string; id: string; base_version: number | null; deleted: boolean; data: Record<string, unknown> }
  const undo = 'm1'
  const refuse = (changes: Change[], code = 'undo_has_content') =>
    Response.json({ results: changes.map((c) => ({ table: c.table, id: c.id, status: 'rejected', code })) }, { status: 409 })
  const accept = (changes: Change[]) =>
    Response.json({
      results: changes.map((c) => ({ table: c.table, id: c.id, status: 'applied', row: { ...c.data, id: c.id, version: 9, deleted_at: null } })),
    })

  /** A trip whose stay the undo shrinks back: end date, nights and the appended day's delete. */
  async function shrink() {
    await db.trips.put(tripRow({ end_date: '2027-05-04' }) as never)
    await db.memberships.put({ trip_id: T1, role: 'owner' })
    await db.days.put({ id: 'd2', trip_id: T1, version: 1, position: 1, deleted_at: null } as never)
    await db.stays.put({ id: 'y1', trip_id: T1, version: 2, nights: 2, deleted_at: null } as never)
    await enqueueChange(db, 'trips', T1, { end_date: '2027-05-03' }, { undo })
    await enqueueChange(db, 'stays', 'y1', { nights: 1 }, { undo })
    await enqueueChange(db, 'days', 'd2', { undo_with: [`trips:${T1}`, 'stays:y1', 'days:d2'] }, { deleted: true, undo })
  }
  /** Lodging creates sort between the undo's stay and its day. */
  const fill = async (count: number) => {
    // One transaction for all entries: a transaction per entry made this test slow under load.
    await db.transaction('rw', [db.lodgings, db.outbox, db.meta], async () => {
      for (let i = 0; i < count; i += 1) await enqueueChange(db, 'lodgings', `l${i}`, { trip_id: T1 })
    })
  }
  const tablesOf = (changes: Change[]) => changes.filter((c) => c.table !== 'lodgings').map((c) => c.table).sort()

  it('go out in one push even when that is over the chunk size', async () => {
    await shrink()
    await fill(499)
    const posts: Change[][] = []
    route({ post: ({ changes }) => (posts.push(changes as never), accept(changes as never)) })
    await engine.syncNow()
    expect(posts.map(tablesOf).filter((t) => t.length > 0)).toEqual([['days', 'stays', 'trips']])
    expect(posts.every((p) => p.length <= 500)).toBe(true)
  })

  it('stay together when a refused push is retried one by one, and are held and discarded together', async () => {
    await shrink()
    await fill(1)
    const posts: Change[][] = []
    route({
      post: ({ changes }) => {
        posts.push(changes as never)
        return changes.some((c) => c.table !== 'lodgings') ? Response.json({ detail: 'no' }, { status: 422 }) : accept(changes as never)
      },
    })
    for (let i = 0; i < 3; i += 1) await engine.syncNow()
    for (const p of posts) expect([0, 3]).toContain(tablesOf(p).length)
    expect((await db.outbox.toArray()).map((e) => e.quarantined)).toEqual([true, true, true])

    // An edit releases one of them: the others are still held, so nothing of the undo goes out.
    await enqueueChange(db, 'trips', T1, { title: 'Later' })
    const before = posts.length
    await engine.syncNow()
    expect(posts.length).toBe(before)

    await engine.discardChange('days:d2')
    expect(await db.outbox.count()).toBe(0)
    expect((await db.stays.get('y1'))?.nights).toBe(2)
    expect((await db.days.get('d2'))?.deleted_at).toBeNull()
  })

  /** The stay as it was when the kept edits went out. */
  let resent: Record<string, unknown> | undefined
  async function refusedThenAccepted(during: () => Promise<void> = async () => undefined) {
    const posts: Change[][] = []
    route({
      post: async ({ changes }) => {
        posts.push(changes as never)
        if (posts.length > 1) {
          resent = await db.stays.get('y1')
          return accept(changes as never)
        }
        await during()
        return refuse(changes as never)
      },
    })
    await engine.syncNow()
    return posts
  }
  const rename = () => enqueueChange(db, 'trips', T1, { title: 'Renamed' })

  it.each(['before the push', 'while the push is in flight'])('keep a trip rename made %s and drop the end date the undo wrote', async (when) => {
    await shrink()
    if (when === 'before the push') await rename()
    const posts = await refusedThenAccepted(when === 'before the push' ? undefined : rename)
    expect(posts.slice(1)).toEqual([[{ table: 'trips', id: T1, base_version: 1, deleted: false, data: { title: 'Renamed' } }]])
    expect((await db.stays.get('y1'))?.nights).toBe(2)
    expect((await db.days.get('d2'))?.deleted_at).toBeNull()
    expect(await db.outbox.count()).toBe(0)
    expect(getSyncErrors().map((e) => e.code)).not.toContain('undo_edit_lost')
  })

  it('keep a later edit of the very field the undo wrote', async () => {
    await shrink()
    await enqueueChange(db, 'trips', T1, { end_date: '2027-05-09' })
    const posts = await refusedThenAccepted()
    expect(posts[1]).toEqual([{ table: 'trips', id: T1, base_version: 1, deleted: false, data: { end_date: '2027-05-09' } }])
  })

  it('keep a delete the user made of a row the undo only changed', async () => {
    await shrink()
    await enqueueChange(db, 'stays', 'y1', {}, { deleted: true })
    const posts = await refusedThenAccepted()
    expect(posts[1]).toEqual([{ table: 'stays', id: 'y1', base_version: 2, deleted: true, data: {} }])
    expect(resent?.deleted_at).toBeTruthy()
    expect(resent?.nights).toBe(2)
  })

  it('tell the user when an edit of a row the undo recreated cannot be kept', async () => {
    await shrink()
    await enqueueChange(db, 'stops', 'fresh', { day_id: D1, place_id: 'p', position: 0 }, { undo })
    await enqueueChange(db, 'stops', 'fresh', { notes: 'mine' })
    const posts = await refusedThenAccepted()
    expect(posts).toHaveLength(1)
    expect(await db.stops.get('fresh')).toBeUndefined()
    expect(await db.outbox.count()).toBe(0)
    expect(getSyncErrors().filter((e) => e.code === 'undo_edit_lost')).toEqual([{ table: 'stops', id: 'fresh', code: 'undo_edit_lost' }])
  })

  it('do not reorder the original day with a position the user set on the day the undo moved a stop to', async () => {
    await shrink()
    await db.stops.put({ id: 'o', day_id: 'd9', version: 1, position: 0, place_id: 'p', deleted_at: null } as never)
    await db.stops.put({ id: 'mv', day_id: 'd9', version: 1, position: 1, place_id: 'p', deleted_at: null } as never)
    await enqueueChange(db, 'stops', 'mv', { day_id: D1, position: 0 }, { undo })
    await enqueueChange(db, 'stops', 'mv', { position: 2 }) // reordered on that day before the refusal
    const posts = await refusedThenAccepted()
    expect(posts.slice(1).flat().filter((c) => c.table === 'stops')).toEqual([])
    expect(await db.outbox.count()).toBe(0)
    expect(await db.stops.get('mv')).toMatchObject({ day_id: 'd9', position: 1 })
  })

  it('drop a held-back follow-up of the refused undo with it', async () => {
    await shrink()
    await db.days.put({ id: D1, trip_id: T1, version: 1, position: 0, overnight_stop_id: null, deleted_at: null } as never)
    await enqueueChange(db, 'stops', 'fresh', { day_id: D1, place_id: 'p', position: 0 }, { undo })
    await enqueueChange(db, 'days', D1, { overnight_stop_id: 'fresh' }, { undo })
    const posts = await refusedThenAccepted()
    expect(posts).toHaveLength(1)
    expect((await db.days.get(D1))?.overnight_stop_id).toBeNull()
    expect(await db.outbox.count()).toBe(0)
  })
})

describe('a refused create keeps what the user wrote', () => {
  const J1 = '00000000-0000-4000-8000-0000000000e1'
  const text = 'Long walk along the cliffs.\nDinner by the harbour.'
  const refuse =
    (code = 'not_found') =>
    (body: { changes: Record<string, unknown>[] }) =>
      Response.json({ results: body.changes.map((c) => ({ table: c.table, id: c.id, status: 'rejected', code })) })

  async function writeNote() {
    await enqueueChange(db, 'journal_entries', J1, { day_id: D1, text })
  }

  it('keeps a refused journal note text across reload and pull, without retrying it', async () => {
    const post = vi.fn(refuse())
    route({ post, get: () => Response.json(pullBody({ trips: [tripRow()] })) })
    await writeNote()

    await engine.syncNow()

    expect(await db.outbox.get(`journal_entries:${J1}`)).toMatchObject({
      data: { day_id: D1, text },
      quarantined: true,
      refused: { code: 'not_found' },
    })
    // The unsaved row does not pose as saved, and the warning shows the entry instead of a one-off error.
    expect(await db.journal_entries.get(J1)).toBeUndefined()
    expect(getSyncErrors()).toEqual([])

    const reloaded = new RumboDb(db.name)
    const next = createSyncEngine(reloaded)
    await next.syncNow()
    expect((await reloaded.outbox.get(`journal_entries:${J1}`))?.data.text).toBe(text)
    expect(post).toHaveBeenCalledTimes(1)
    await next.stop()
    reloaded.close()
  })

  it('does not block other changes and is wiped with the rest of the database', async () => {
    route({
      post: (body) =>
        Response.json({
          results: body.changes.map((c) =>
            c.id === J1
              ? { table: c.table, id: c.id, status: 'rejected', code: 'not_found' }
              : { table: c.table, id: c.id, status: 'applied', row: { id: c.id, version: 1, deleted_at: null } },
          ),
        }),
    })
    await writeNote()
    await engine.syncNow()

    await enqueueChange(db, 'trips', T1, { title: 'Later' })
    await engine.syncNow()

    expect(await db.outbox.get(`trips:${T1}`)).toBeUndefined()
    expect(await db.outbox.count()).toBe(1)
    await db.clearAll()
    expect(await db.outbox.count()).toBe(0)
  })

  it('keeps the text when the trip is gone for me, but not the trip', async () => {
    route({ post: refuse('forbidden'), get: () => Response.json(pullBody({ memberships: [] })) })
    await db.trips.put(tripRow())
    await db.days.put({ id: D1, version: 1, trip_id: T1 })
    await enqueueChange(db, 'expenses', 'e1', { trip_id: T1, day_id: D1, amount_minor: 500, note: 'Ferry snacks' })

    await engine.syncNow()

    expect(await db.trips.get(T1)).toBeUndefined()
    expect((await db.outbox.get('expenses:e1'))?.data.note).toBe('Ferry snacks')
  })

  it.each([
    ['private_notes', { trip_id: T1, day_id: D1, text: 'secret' }],
    ['bookings', { trip_id: T1, type: 'activity', provider: 'Tours' }],
    ['checklist_items', { trip_id: T1, title: 'Sunscreen' }],
    ['stops', { day_id: D1, place_id: 'p1', notes: 'Ask for Ana' }],
  ] as const)('keeps a refused %s create', async (table, data) => {
    route({ post: refuse() })
    await enqueueChange(db, table, 'x1', data)

    await engine.syncNow()

    expect((await db.outbox.get(`${table}:x1`))?.data).toEqual(data)
    expect(await db.table(table).get('x1')).toBeUndefined()
  })

  it('drops a refused booking that only has a type or empty details', async () => {
    route({ post: refuse() })
    await enqueueChange(db, 'bookings', 'b1', { trip_id: T1, type: 'activity', details: {}, provider: '  ' })

    await engine.syncNow()

    expect(await db.outbox.count()).toBe(0)
    expect(getSyncErrors()).toHaveLength(1)
  })

  it('does not let a kept refused create hold up the split-drive offer', async () => {
    await db.setMeta(splitHoldKey(D1), { appliedAt: 1, syncedAt: null, keys: ['stops:s1'] })
    route({ post: refuse() })
    await enqueueChange(db, 'stops', 's1', { day_id: D1, place_id: 'p1', notes: 'late check-in' })

    await engine.syncNow()

    expect((await readSplitHold(db, D1))?.drained).toBe(true)
  })

  it('still drops a refused create with nothing written in it', async () => {
    route({ post: refuse() })
    await enqueueChange(db, 'stops', 's1', { day_id: D1, place_id: 'p1', kind: 'sight' })

    await engine.syncNow()

    expect(await db.outbox.count()).toBe(0)
    expect(getSyncErrors()).toHaveLength(1)
  })

  it('pushes a kept entry again only after a new edit', async () => {
    const post = vi.fn(refuse())
    route({ post })
    await writeNote()
    await engine.syncNow()

    await enqueueChange(db, 'journal_entries', J1, { text: 'Shorter' })

    expect(await db.journal_entries.get(J1)).toMatchObject({ day_id: D1, text: 'Shorter' })
    expect((await db.outbox.get(`journal_entries:${J1}`))?.refused).toBeUndefined()
  })

  it('discarding removes the kept text and nothing else', async () => {
    route({ post: refuse() })
    await writeNote()
    await enqueueChange(db, 'private_notes', 'n1', { trip_id: T1, text: 'keep me' })
    await engine.syncNow()

    await engine.discardChange(`journal_entries:${J1}`)

    expect((await db.outbox.toArray()).map((e) => e.key)).toEqual(['private_notes:n1'])
  })

  it('keeps the typed text of a refused edit, shows the old row and does not retry it', async () => {
    const post = vi.fn(refuse('forbidden'))
    route({ post })
    await db.days.put({ id: D1, version: 1, trip_id: T1 })
    await db.stops.put({ id: 's1', version: 3, day_id: D1, place_id: 'p1', notes: 'old note' } as never)
    await enqueueChange(db, 'stops', 's1', { notes: 'Ask for Ana at the desk' })

    await engine.syncNow()

    expect(await db.outbox.get('stops:s1')).toMatchObject({
      data: { notes: 'Ask for Ana at the desk' },
      quarantined: true,
      refused: { code: 'forbidden' },
    })
    expect(await db.stops.get('s1')).toMatchObject({ notes: 'old note', version: 3 })
    expect(getSyncErrors()).toEqual([])
    await engine.syncNow()
    expect(post).toHaveBeenCalledTimes(1)

    await engine.discardChange('stops:s1')
    expect(await db.outbox.count()).toBe(0)
    expect(await db.stops.get('s1')).toMatchObject({ notes: 'old note' })
  })

  it.each([
    ['journal_entries', { day_id: D1 }],
    ['private_notes', { trip_id: T1, day_id: D1 }],
  ] as const)('keeps the text of an edited %s whose day was deleted meanwhile', async (table, scope) => {
    const gone = (body: { changes: Record<string, unknown>[] }) =>
      Response.json({
        results: body.changes.map((c) => ({ table: c.table, id: c.id, status: 'conflict', row: { id: c.id, version: 4, deleted_at: '2026-12-01T00:00:00Z', text: 'old' } })),
      })
    const post = vi.fn(gone)
    route({ post })
    await db.days.put({ id: D1, version: 1, trip_id: T1 })
    await db.table(table).put({ id: 'n1', version: 3, text: 'old', ...scope })
    await enqueueChange(db, table, 'n1', { text: 'Edited at the harbour' })

    await engine.syncNow()

    expect(await db.outbox.get(`${table}:n1`)).toMatchObject({
      data: { text: 'Edited at the harbour' },
      quarantined: true,
      refused: { code: 'not_found' },
    })
    expect((await db.outbox.get(`${table}:n1`))?.conflict).toBeUndefined()
    expect(await db.table(table).get('n1')).toMatchObject({ text: 'old' })
    await engine.syncNow()
    expect(post).toHaveBeenCalledTimes(1)

    await engine.discardChange(`${table}:n1`)
    expect(await db.outbox.count()).toBe(0)
  })

  it('still shows a general conflict for an edit of a note someone else changed', async () => {
    route({
      post: (body: { changes: Record<string, unknown>[] }) =>
        Response.json({ results: body.changes.map((c) => ({ table: c.table, id: c.id, status: 'conflict', row: { id: c.id, version: 4, deleted_at: null, text: 'theirs' } })) }),
    })
    await db.journal_entries.put({ id: 'n1', version: 3, day_id: D1, text: 'old' } as never)
    await enqueueChange(db, 'journal_entries', 'n1', { text: 'mine' })

    await engine.syncNow()

    expect((await db.outbox.get('journal_entries:n1'))?.conflict).toBeTruthy()
    expect((await db.outbox.get('journal_entries:n1'))?.refused).toBeUndefined()
  })

  it('still drops a refused edit with nothing typed in it', async () => {
    route({ post: refuse('forbidden') })
    await db.days.put({ id: D1, version: 1, trip_id: T1 })
    await db.stops.put({ id: 's1', version: 3, day_id: D1, place_id: 'p1', position: 0 } as never)
    await enqueueChange(db, 'stops', 's1', { position: 1 })

    await engine.syncNow()

    expect(await db.outbox.count()).toBe(0)
    expect(getSyncErrors()).toHaveLength(1)
  })

  it('lets a pull replace the row of a kept refused edit', async () => {
    route({ post: refuse('forbidden'), get: () => Response.json(pullBody({ stops: [{ id: 's1', version: 4, day_id: D1, place_id: 'p1', notes: 'theirs', deleted_at: null }] })) })
    await db.stops.put({ id: 's1', version: 3, day_id: D1, place_id: 'p1', notes: 'old note' } as never)
    await enqueueChange(db, 'stops', 's1', { notes: 'mine' })

    await engine.syncNow()

    expect(await db.stops.get('s1')).toMatchObject({ notes: 'theirs', version: 4 })
    expect((await db.outbox.get('stops:s1'))?.data.notes).toBe('mine')
  })

  describe('Try again', () => {
    const applied = (body: { changes: Record<string, unknown>[] }) =>
      Response.json({
        results: body.changes.map((c) => ({ table: c.table, id: c.id, status: 'applied', row: { id: c.id, version: 1, deleted_at: null, ...(c.data as object) } })),
      })

    it('sends a create refused for a temporary reason once the cause is gone', async () => {
      let ok = false
      const post = vi.fn((body: { changes: Record<string, unknown>[] }) => (ok ? applied(body) : refuse('FX_RATE_UNAVAILABLE')(body)))
      route({ post })
      await enqueueChange(db, 'expenses', 'e1', { trip_id: T1, day_id: D1, amount_minor: 500, note: 'Ferry snacks' })
      await engine.syncNow()
      expect((await db.outbox.get('expenses:e1'))?.refused).toBeTruthy()
      expect(await db.expenses.get('e1')).toBeUndefined()

      ok = true
      await engine.retryChange('expenses:e1')

      expect(post).toHaveBeenCalledTimes(2)
      expect(await db.outbox.count()).toBe(0)
      expect(await db.expenses.get('e1')).toMatchObject({ note: 'Ferry snacks', version: 1 })
    })

    it('sends a refused edit again and keeps it when it is refused again', async () => {
      let ok = false
      const post = vi.fn((body: { changes: Record<string, unknown>[] }) => (ok ? applied(body) : refuse('place_quota')(body)))
      route({ post })
      await db.stops.put({ id: 's1', version: 3, day_id: D1, place_id: 'p1', notes: 'old' } as never)
      await enqueueChange(db, 'stops', 's1', { notes: 'typed' })
      await engine.syncNow()

      await engine.retryChange('stops:s1')
      expect(await db.outbox.get('stops:s1')).toMatchObject({ refused: { code: 'place_quota' }, data: { notes: 'typed' } })

      ok = true
      await engine.retryChange('stops:s1')
      expect(await db.outbox.count()).toBe(0)
      expect(await db.stops.get('s1')).toMatchObject({ notes: 'typed' })
    })

    it('does nothing for an entry that is not a kept refusal', async () => {
      const post = vi.fn(refuse())
      route({ post })
      await engine.retryChange('stops:none')
      expect(post).not.toHaveBeenCalled()
    })
  })

  it('does not send a day update pointing at a refused stop forever', async () => {
    const post = vi.fn(refuse('invalid'))
    route({ post })
    await db.days.put({ id: D1, version: 1, trip_id: T1 })
    await enqueueChange(db, 'stops', 's1', { day_id: D1, place_id: 'p1', notes: 'late check-in' })
    await enqueueChange(db, 'days', D1, { overnight_stop_id: 's1' })

    await engine.syncNow()

    expect(await db.outbox.get(`days:${D1}`)).toBeUndefined()
  })

  it('takes the server row without the dropped link over the local one', async () => {
    route({
      post: (body) =>
        Response.json({
          results: body.changes.map((c) => ({
            table: c.table,
            id: c.id,
            status: 'applied',
            row: { id: c.id, version: 1, deleted_at: null, trip_id: T1, day_id: null, booking_id: null, note: 'Dinner' },
          })),
        }),
    })
    await enqueueChange(db, 'expenses', 'e1', { trip_id: T1, day_id: D1, booking_id: 'b1', note: 'Dinner' })

    await engine.syncNow()

    expect(await db.expenses.get('e1')).toMatchObject({ day_id: null, booking_id: null })
    expect(await db.outbox.count()).toBe(0)
  })
})

describe('keeping a day without a stay: the push never splits a lodging (rumbo-11y.317)', () => {
  type Row = Record<string, unknown> & { id: string }
  type Sent = { table: string; id: string; base_version: number | null; data: Record<string, unknown> }

  /**
   * The server's day rules (sync/service.py, update_day/create_day): one push is applied in table order, then
   * request order; a change that differs in nothing is a no-op; a stale version conflicts; a position inserts
   * and shifts; a lodging split by an update is refused; a day leaving a stay recounts that stay's nights.
   */
  function fakeServer(days: Row[], stays: Row[]) {
    const state = { days: days.map((d) => ({ ...d })), stays: stays.map((s) => ({ ...s })) }
    const pushes: Sent[][] = []
    const splits: string[] = []
    const rejected: string[] = []
    const ordered = () => [...state.days].sort((a, b) => (a.position as number) - (b.position as number))
    const split = () => {
      const ids = ordered().map((d) => d.lodging_id)
      return ids.some((l, i) => l && ids.indexOf(l) < i && ids[i - 1] !== l)
    }
    const place = (row: Row, position: number) => {
      const order = ordered().filter((d) => d !== row)
      order.splice(Math.min(position, order.length), 0, row)
      for (const [i, d] of order.entries()) if (d.position !== i) Object.assign(d, { position: i, version: (d.version as number) + 1 })
    }
    const apply = (c: Sent) => {
      const rows = c.table === 'days' ? state.days : c.table === 'stays' ? state.stays : null
      if (!rows) return { table: c.table, id: c.id, status: 'applied', row: { id: c.id, ...c.data, version: (c.base_version ?? 0) + 1 } }
      let row = rows.find((r) => r.id === c.id)
      const answer = (status: string) => ({ table: c.table, id: c.id, status, row: { ...row! } })
      if (!row) {
        row = { ...c.data, id: c.id, version: 1, deleted_at: null, position: rows.length }
        rows.push(row)
        if (c.table === 'days') place(row, c.data.position as number)
      } else {
        const differing = Object.keys(c.data).filter((k) => row![k] !== c.data[k])
        if (differing.length === 0) return answer('applied')
        if (row.version !== c.base_version) return answer('conflict')
        const before = { ...row }
        for (const k of differing) if (k !== 'position') row[k] = c.data[k]
        row.version = (row.version as number) + 1
        if (differing.includes('position')) place(row, c.data.position as number)
        if (c.table === 'days') {
          if ((differing.includes('lodging_id') || differing.includes('position')) && split()) {
            rejected.push(`${c.id} ${JSON.stringify(c.data)}`)
            Object.assign(row, before)
            return answer('rejected')
          }
          if (differing.includes('stay_id')) {
            const old = state.stays.find((s) => s.id === before.stay_id)
            if (old) old.nights = state.days.filter((d) => d.stay_id === old.id).length
          }
        }
      }
      if (c.table === 'days' && split()) splits.push(`after ${c.id} ${JSON.stringify(c.data)}`)
      return answer('applied')
    }
    route({
      post: (body) => {
        const changes = body.changes as unknown as Sent[]
        pushes.push(changes)
        const results = new Map(
          [...changes].sort((x, y) => SYNC_TABLES.indexOf(x.table as never) - SYNC_TABLES.indexOf(y.table as never)).map((c) => [c, apply(c)]),
        )
        return Response.json({ results: changes.map((c) => results.get(c)) })
      },
    })
    /** The day changes in the order sent, per push. */
    const sentDays = () => pushes.map((p) => p.filter((c) => c.table === 'days').map((c) => ({ id: c.id, data: c.data })))
    return { state, sentDays, splits, rejected, ordered }
  }

  const day = (id: string, position: number, stay_id: string | null, lodging_id: string | null): Row => ({
    id, version: 2, trip_id: T1, position, title: null, notes: null, overnight_stop_id: null, stay_id, lodging_id, deleted_at: null,
  })
  const stay = (id: string, position: number, nights: number): Row => ({ id, version: 1, trip_id: T1, place_id: 'pl', position, nights, notes: null, deleted_at: null })

  async function seed(days: Row[], stays: Row[]) {
    await db.setMeta('cursor', 'c')
    await db.trips.put(tripRow({ start_date: null, end_date: null }))
    await db.memberships.put({ trip_id: T1, role: 'editor' })
    await db.stays.bulkPut(stays as never[])
    await db.lodgings.put({ id: 'L', version: 1, trip_id: T1, place_id: 'pl', booking_id: null, notes: null, deleted_at: null })
    await db.days.bulkPut(days as never[])
    return fakeServer(days, stays)
  }

  async function expectConverged(server: ReturnType<typeof fakeServer>) {
    const pick = (d: Record<string, unknown>) => [d.id, d.position, d.stay_id ?? null, d.lodging_id ?? null, d.title ?? null]
    const local = (await db.days.toArray()).sort((a, b) => (a.position as number) - (b.position as number))
    expect(server.ordered().map(pick)).toEqual(local.map(pick))
    const nights = (rows: Record<string, unknown>[]) => rows.map((s) => [s.id, s.nights]).sort()
    expect(nights(server.state.stays)).toEqual(nights(await db.stays.toArray()))
    expect(await db.outbox.toArray()).toEqual([])
    expect(server.rejected).toEqual([])
    expect(server.splits).toEqual([])
  }

  /** Lodging L on d1 (stays in A), d2 (A's last day, to be kept) and d3 (a day of stay B). */
  const shared = () => seed([day('d1', 0, 'A', 'L'), day('d2', 1, 'A', 'L'), day('d3', 2, 'B', 'L')], [stay('A', 0, 2), stay('B', 1, 1)])
  /** The kept day is the lodging's last day. */
  const simple = () => seed([day('d1', 0, 'A', 'L'), day('d2', 1, 'A', 'L'), day('d3', 2, 'B', null)], [stay('A', 0, 2), stay('B', 1, 1)])

  it('frees the later day before the kept one, even when the kept day was queued earlier', async () => {
    const server = await shared()
    await enqueueChange(db, 'days', 'd2', { title: 'Sintra' })
    await writeSetStayNights(db, 'A', 1, true)
    await engine.syncNow()
    expect(server.sentDays()).toEqual([[
      { id: 'd3', data: { lodging_id: null } },
      { id: 'd2', data: { title: 'Sintra', stay_id: null, lodging_id: null } },
    ]])
    await expectConverged(server)
  })

  it('keeps the simple case as one change', async () => {
    const server = await simple()
    await writeSetStayNights(db, 'A', 1, true)
    await engine.syncNow()
    expect(server.sentDays()).toEqual([[{ id: 'd2', data: { stay_id: null, lodging_id: null } }]])
    await expectConverged(server)
  })

  it('keep, then nights + before the first sync: frees the lodging first, then adds the day, then moves and detaches', async () => {
    const server = await shared()
    await writeSetStayNights(db, 'A', 1, true)
    await writeSetStayNights(db, 'A', 2)
    const added = (await db.days.toArray()).find((d) => !['d1', 'd2', 'd3'].includes(d.id))!.id
    await engine.syncNow()
    const [first, ...later] = server.sentDays()
    expect(first.map((c) => c.id)).toEqual(['d3', 'd2', added])
    expect(first[0].data).toEqual({ lodging_id: null })
    expect(first[1].data).toEqual({ lodging_id: null })
    expect(later.flat()).toContainEqual({ id: 'd2', data: { stay_id: null, position: 2 } })
    await expectConverged(server)
  })

  it('keep, then nights + before the first sync, when the kept day is the last of its lodging', async () => {
    const server = await simple()
    await writeSetStayNights(db, 'A', 1, true)
    await writeSetStayNights(db, 'A', 2)
    await engine.syncNow()
    await expectConverged(server)
  })

  it('keeps two days one after the other and then adds a night, farthest first', async () => {
    const server = await seed(
      [day('d1', 0, 'A', 'L'), day('d2', 1, 'A', 'L'), day('d3', 2, 'A', 'L'), day('d4', 3, 'B', null)],
      [stay('A', 0, 3), stay('B', 1, 1)],
    )
    await writeSetStayNights(db, 'A', 2, true)
    await writeSetStayNights(db, 'A', 1, true)
    await writeSetStayNights(db, 'A', 2)
    await engine.syncNow()
    expect(server.sentDays()[0].slice(0, 2).map((c) => c.id)).toEqual(['d3', 'd2'])
    await expectConverged(server)
  })
})

// One live row per target on the server (private note: per target; absence: per day and member; expense: per booking),
// so a create must not reach it while the create it replaces is still to be deleted there.
describe('delete and create again while the first create is unanswered', () => {
  type Change = { table: string; id: string; base_version: number | null; deleted: boolean; data: Record<string, unknown> }
  type Row = Record<string, unknown> & { id: string; version: number; deleted_at: string | null }
  let server: Map<string, Row>

  const targets: Record<string, { columns: string[]; code?: string }> = {
    private_notes: { columns: ['trip_id', 'day_id', 'stop_id'] },
    day_absences: { columns: ['day_id', 'user_id'], code: 'already_absent' },
    expenses: { columns: ['booking_id'], code: 'booking_expense_exists' },
  }
  function apply(c: Change) {
    const key = `${c.table}:${c.id}`
    let row = server.get(key)
    const result = (status: string, of: Row | null | undefined = row, code?: string) => ({ table: c.table, id: c.id, status, code, row: of ? { ...of } : null })
    if (c.base_version === null) {
      if (row) return result('applied')
      const { columns, code } = targets[c.table]
      const clash = [...server.entries()].find(([k, r]) => k.startsWith(`${c.table}:`) && !r.deleted_at && columns.every((col) => (r[col] ?? null) === (c.data[col] ?? null)))?.[1]
      if (clash) return code ? result('rejected', null, code) : result('conflict', clash)
      row = { id: c.id, version: 1, deleted_at: null, ...c.data }
      server.set(key, row)
      return result('applied')
    }
    if (!row) return result('rejected', null, 'not_found')
    if (c.deleted && row.deleted_at) return result('applied')
    if (row.version !== c.base_version) return result('conflict')
    Object.assign(row, c.deleted ? { deleted_at: NOW } : c.data, { version: row.version + 1 })
    return result('applied')
  }

  beforeEach(() => {
    server = new Map()
  })

  const note = async (text: string) => {
    const { writeSaveNote } = await import('../../features/notes/local')
    await writeSaveNote(db, T1, { kind: 'day', id: D1 }, text)
  }
  const absent = async (value: boolean) => {
    const { writeSetAbsent } = await import('../../features/trips/local')
    await writeSetAbsent(db, D1, 'u2', value)
  }
  let expense: string | null = null
  const booked = async (note: string) => {
    if (note) {
      expense = crypto.randomUUID()
      await enqueueChange(db, 'expenses', expense, { trip_id: T1, booking_id: 'b1', note })
    } else await enqueueChange(db, 'expenses', expense!, {}, { deleted: true })
  }
  const cases = [
    { table: 'private_notes', first: () => note('first'), remove: () => note(''), again: () => note('second'), expected: { text: 'second' } },
    { table: 'day_absences', first: () => absent(true), remove: () => absent(false), again: () => absent(true), expected: { user_id: 'u2' } },
    { table: 'expenses', first: () => booked('first'), remove: () => booked(''), again: () => booked('second'), expected: { note: 'second' } },
  ] as const

  async function endsWithTheSecondCreate(table: (typeof cases)[number]['table'], expected: Record<string, unknown>) {
    const live = [...server.values()].filter((r) => !r.deleted_at)
    expect(live).toEqual([expect.objectContaining(expected)])
    const rows = (await db.table(table).toArray()).filter((r) => !r.deleted_at)
    expect(rows).toEqual([expect.objectContaining({ id: live[0].id, ...expected })])
    expect(await db.outbox.toArray()).toEqual([])
    expect(getSyncErrors()).toEqual([])
  }

  async function seed() {
    await db.trips.put(tripRow() as never)
    await db.days.put({ id: D1, version: 1, trip_id: T1, position: 0, deleted_at: null } as never)
    await db.memberships.put({ trip_id: T1, role: 'owner' })
  }
  const answer = (init: RequestInit) => {
    const results = (JSON.parse(init.body as string) as { changes: Change[] }).changes.map(apply)
    return Response.json({ results })
  }

  it.each(cases)('$table: the first push applied but its answer was lost', async ({ table, first, remove, again, expected }) => {
    await seed()
    let lost = true
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return Promise.resolve(Response.json(pullBody()))
      const response = answer(init)
      if (!lost) return Promise.resolve(response)
      lost = false
      return Promise.reject(new TypeError('network'))
    })
    await first()
    await engine.syncNow()
    await remove()
    await again()
    await engine.syncNow()
    await endsWithTheSecondCreate(table, expected)
  })

  it.each(cases)('$table: the first push is still in flight', async ({ table, first, remove, again, expected }) => {
    await seed()
    let release: (() => void) | undefined
    let held = false
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return Promise.resolve(Response.json(pullBody()))
      const response = answer(init)
      if (held) return Promise.resolve(response)
      held = true
      return new Promise<Response>((resolve) => (release = () => resolve(response)))
    })
    await first()
    const run = engine.syncNow()
    await vi.waitFor(() => expect(release).toBeDefined())
    await remove()
    await again()
    release!()
    await run
    await endsWithTheSecondCreate(table, expected)
  })
})

describe('live pull while the app is open (rumbo-vsk.44)', () => {
  let visibility: ReturnType<typeof vi.spyOn>
  const pulls = () => fetchMock.mock.calls.filter(([, init]) => (init?.method ?? 'GET') === 'GET').length
  const quiet = async () => {
    for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r))
  }
  const show = (state: 'visible' | 'hidden') => {
    visibility.mockReturnValue(state)
    document.dispatchEvent(new Event('visibilitychange'))
  }

  beforeEach(() => {
    visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    route({ get: () => Response.json(pullBody({ trips: [tripRow()] })) })
  })

  async function started() {
    engine.start()
    await vi.waitFor(() => expect(engine.lastCompletedAt()).not.toBeNull())
    await quiet()
    return pulls()
  }

  it('pulls when the app becomes visible again after the throttle, once', async () => {
    const base = await started()
    show('hidden')
    await vi.advanceTimersByTimeAsync(11_000)
    show('visible')
    await vi.waitFor(() => expect(pulls()).toBeGreaterThan(base))
    await quiet()
    const after = pulls()
    expect(after - base).toBeGreaterThanOrEqual(1)
    show('hidden')
    show('visible')
    await quiet()
    expect(pulls()).toBe(after) // within the throttle
  })

  it('ignores a visibilitychange to hidden and a foreground within the throttle after start', async () => {
    const base = await started()
    show('hidden')
    await quiet()
    show('visible')
    await quiet()
    expect(pulls()).toBe(base)
  })

  it('pulls every 60 s while visible and online, never while hidden or offline', async () => {
    const base = await started()
    await vi.advanceTimersByTimeAsync(60_000)
    await vi.waitFor(() => expect(pulls()).toBeGreaterThan(base))
    await quiet()
    const one = pulls()
    visibility.mockReturnValue('hidden')
    await vi.advanceTimersByTimeAsync(180_000)
    await quiet()
    expect(pulls()).toBe(one)
    visibility.mockReturnValue('visible')
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await vi.advanceTimersByTimeAsync(180_000)
    await quiet()
    expect(pulls()).toBe(one)
    online.mockReturnValue(true)
    await vi.advanceTimersByTimeAsync(60_000)
    await vi.waitFor(() => expect(pulls()).toBeGreaterThan(one))
    online.mockRestore()
  })

  it('removes the listener and the timer on stop()', async () => {
    const base = await started()
    await engine.stop()
    show('hidden')
    await vi.advanceTimersByTimeAsync(11_000)
    show('visible')
    await vi.advanceTimersByTimeAsync(300_000)
    await quiet()
    expect(pulls()).toBe(base)
  })
})
