import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enqueueChange, onOutboxWrite, undoRefusedGroupKey, undoRefusedKey } from '../../shared/offline/outbox'
import { RumboDb, type SyncedRow } from '../../shared/offline/db'
import type { ProposalApplied } from './api'
import { canRetryUndo, readUndoState, runUndo, undoMetaKey } from './undo'

let db: RumboDb
beforeEach(async () => {
  db = new RumboDb(`undo-${crypto.randomUUID()}`)
  await db.trips.put({ id: 't1', version: 4, end_date: '2026-06-05', deleted_at: null } as SyncedRow)
  await db.days.put({ id: 'd1', trip_id: 't1', version: 3, lodging_id: null, title: 'Renamed', position: 0, deleted_at: null } as SyncedRow)
  await db.stops.bulkPut([
    { id: 's1', day_id: 'd1', version: 2, position: 0, place_id: 'p1', deleted_at: null },
    { id: 's2', day_id: 'd1', version: 5, position: 1, place_id: 'p2', deleted_at: null },
  ] as SyncedRow[])
})
afterEach(async () => {
  await db.delete()
})

const applied = (undo: ProposalApplied['undo']): ProposalApplied => ({
  op_indexes: [0],
  undo,
  days: [{ day_id: 'd1', version: 3, lodging_id: null, stops: [{ id: 's1', version: 2 }, { id: 's2', version: 5 }] }],
})
const deleteS2: ProposalApplied['undo'] = [{ table: 'stops', id: 's2', base_version: 5, deleted: true, data: {} }]

describe('readUndoState', () => {
  it('is available right after confirm and pull', async () => {
    expect(await readUndoState(db, 'm1', applied(deleteS2))).toBe('available')
  })

  it('is hidden when the proposal has no undo plan', async () => {
    expect(await readUndoState(db, 'm1', applied(null))).toBe('hidden')
  })

  it('is hidden when the proposal was not applied (no record)', async () => {
    expect(await readUndoState(db, 'm1', null)).toBe('hidden')
  })

  it('is hidden after the day got another version', async () => {
    await db.days.update('d1', { version: 4 })
    expect(await readUndoState(db, 'm1', applied(deleteS2))).toBe('hidden')
  })

  it('is hidden after a stop was added to a touched day', async () => {
    await db.stops.put({ id: 's3', day_id: 'd1', version: 1, position: 2, deleted_at: null } as SyncedRow)
    expect(await readUndoState(db, 'm1', applied(deleteS2))).toBe('hidden')
  })

  it('is hidden after a stop of a touched day was removed', async () => {
    await db.stops.update('s1', { deleted_at: '2026-01-01T00:00:00Z' })
    expect(await readUndoState(db, 'm1', applied(deleteS2))).toBe('hidden')
  })

  it('is hidden after the day got another lodging', async () => {
    await db.days.update('d1', { lodging_id: 'l1' })
    expect(await readUndoState(db, 'm1', applied(deleteS2))).toBe('hidden')
  })

  it('is hidden when a lodging of the undo plan changed place since the confirm (split drive)', async () => {
    await db.days.update('d1', { lodging_id: 'l1' })
    await db.lodgings.put({ id: 'l1', trip_id: 't1', version: 4, place_id: 'part1-place', deleted_at: null } as SyncedRow)
    const a: ProposalApplied = {
      ...applied([{ table: 'lodgings', id: 'l1', base_version: 2, data: { place_id: 'old' } }]),
      days: [{ day_id: 'd1', version: 3, lodging_id: 'l1', stops: [{ id: 's1', version: 2 }, { id: 's2', version: 5 }] }],
    }
    expect(await readUndoState(db, 'm1', a)).toBe('hidden')
  })

  it('is hidden while a queued edit changes the place of the day lodging (plan has no lodging change)', async () => {
    await db.days.update('d1', { lodging_id: 'l1' })
    await db.lodgings.put({ id: 'l1', trip_id: 't1', version: 2, place_id: 'p', deleted_at: null } as SyncedRow)
    await enqueueChange(db, 'lodgings', 'l1', { place_id: 'part1-place' })
    const a: ProposalApplied = {
      ...applied(deleteS2),
      days: [{ day_id: 'd1', version: 3, lodging_id: 'l1', stops: [{ id: 's1', version: 2 }, { id: 's2', version: 5 }] }],
    }
    expect(await readUndoState(db, 'm1', a)).toBe('hidden')
  })

  const withLodging = (lodging_version?: number | null): ProposalApplied => ({
    ...applied(deleteS2),
    days: [{ day_id: 'd1', version: 3, lodging_id: 'l1', ...(lodging_version === undefined ? {} : { lodging_version }), stops: [{ id: 's1', version: 2 }, { id: 's2', version: 5 }] }],
  })

  it('is hidden when the day lodging has another version than right after the confirm (synced split drive)', async () => {
    await db.days.update('d1', { lodging_id: 'l1' })
    await db.lodgings.put({ id: 'l1', trip_id: 't1', version: 5, place_id: 'part1-place', deleted_at: null } as SyncedRow)
    expect(await readUndoState(db, 'm1', withLodging(4))).toBe('hidden')
  })

  it('stays available when the day lodging still has the version of the confirm (also one the confirm itself created or changed)', async () => {
    await db.days.update('d1', { lodging_id: 'l1' })
    await db.lodgings.put({ id: 'l1', trip_id: 't1', version: 4, place_id: 'p', deleted_at: null } as SyncedRow)
    expect(await readUndoState(db, 'm1', withLodging(4))).toBe('available')
  })

  it('keeps today\'s behaviour for an old plan without lodging_version', async () => {
    await db.days.update('d1', { lodging_id: 'l1' })
    await db.lodgings.put({ id: 'l1', trip_id: 't1', version: 9, place_id: 'p', deleted_at: null } as SyncedRow)
    expect(await readUndoState(db, 'm1', withLodging())).toBe('available')
    expect(await readUndoState(db, 'm1', withLodging(null))).toBe('available')
  })

  it('is hidden when the day lodging row is gone locally', async () => {
    await db.days.update('d1', { lodging_id: 'l1' })
    const a: ProposalApplied = {
      ...applied(deleteS2),
      days: [{ day_id: 'd1', version: 3, lodging_id: 'l1', stops: [{ id: 's1', version: 2 }, { id: 's2', version: 5 }] }],
    }
    expect(await readUndoState(db, 'm1', a)).toBe('hidden')
  })

  it('is hidden when an undo row has another version locally', async () => {
    await db.stops.update('s2', { version: 6 })
    expect(await readUndoState(db, 'm1', applied(deleteS2))).toBe('hidden')
  })

  it('is hidden while a local edit of an affected row is queued', async () => {
    await db.outbox.put({ key: 'stops:s1', table: 'stops', id: 's1', base_version: 2, deleted: false, data: { notes: 'x' }, rev: 1 })
    expect(await readUndoState(db, 'm1', applied(deleteS2))).toBe('hidden')
  })

  it('checks only the first of two changes on one row (the second base is first + 1)', async () => {
    const undo: ProposalApplied['undo'] = [
      { table: 'stops', id: 's2', base_version: 5, data: { day_id: 'd0' } },
      { table: 'stops', id: 's2', base_version: 6, data: { position: 1 } },
    ]
    expect(await readUndoState(db, 'm1', applied(undo))).toBe('available')
  })

  it('checks a trips change against the local trip version', async () => {
    const undo: ProposalApplied['undo'] = [{ table: 'trips', id: 't1', base_version: 3, data: { end_date: null } }]
    expect(await readUndoState(db, 'm1', applied(undo))).toBe('hidden')
    await db.trips.update('t1', { version: 3 })
    expect(await readUndoState(db, 'm1', applied(undo))).toBe('available')
  })

  it('is undone after runUndo', async () => {
    await runUndo(db, 'm1', applied(deleteS2))
    expect(await readUndoState(db, 'm1', applied(deleteS2))).toBe('undone')
    expect(await db.getMeta(undoMetaKey('m1'))).toBe(true)
  })
})

describe('runUndo', () => {
  it('queues a delete for a created stop and closes the gap, offline', async () => {
    expect(await runUndo(db, 'm1', applied(deleteS2))).toBe(true)
    const entry = await db.outbox.get('stops:s2')
    expect(entry).toMatchObject({ base_version: 5, deleted: true })
    expect((await db.stops.get('s2'))?.deleted_at).toBeTruthy()
  })

  it('queues a recreated stop with base_version null and renumbers neighbours', async () => {
    const data = { day_id: 'd1', place_id: 'p9', kind: 'other', position: 0, duration_minutes: null, notes: null, planned_arrival: null, planned_departure: null }
    await runUndo(db, 'm1', applied([{ table: 'stops', id: 's9', base_version: null, data }]))
    expect(await db.outbox.get('stops:s9')).toMatchObject({ base_version: null, deleted: false, data })
    expect(await db.stops.get('s9')).toMatchObject({ day_id: 'd1', position: 0 })
    expect((await db.stops.get('s1'))?.position).toBe(1)
    expect((await db.stops.get('s2'))?.position).toBe(2)
  })

  it('queues a day rename and a trips end-date change with their base versions', async () => {
    await runUndo(
      db,
      'm1',
      applied([
        { table: 'days', id: 'd1', base_version: 3, data: { title: null } },
        { table: 'trips', id: 't1', base_version: 4, data: { end_date: '2026-06-03' } },
      ]),
    )
    expect(await db.outbox.get('days:d1')).toMatchObject({ base_version: 3, data: { title: null } })
    expect(await db.outbox.get('trips:t1')).toMatchObject({ base_version: 4, data: { end_date: '2026-06-03' } })
    expect((await db.trips.get('t1'))?.end_date).toBe('2026-06-03')
  })

  it('queues a stop move as one change with day and position, offline', async () => {
    await db.stops.put({ id: 's3', day_id: 'd2', version: 1, position: 0, deleted_at: null } as SyncedRow)
    const undo: ProposalApplied['undo'] = [{ table: 'stops', id: 's3', base_version: 1, data: { day_id: 'd1', position: 0 } }]
    const a: ProposalApplied = { ...applied(undo), days: [...applied(undo).days, { day_id: 'd2', version: 1, lodging_id: null, stops: [{ id: 's3', version: 1 }] }] }
    await db.days.put({ id: 'd2', trip_id: 't1', version: 1, lodging_id: null, position: 1, deleted_at: null } as SyncedRow)
    expect(await runUndo(db, 'm1', a)).toBe(true)
    expect(await db.outbox.count()).toBe(1)
    expect(await db.outbox.get('stops:s3')).toMatchObject({ base_version: 1, data: { day_id: 'd1', position: 0 } })
  })

  it('merges two lodging changes on one row into one entry', async () => {
    await runUndo(
      db,
      'm1',
      applied([
        { table: 'stops', id: 's2', base_version: 5, data: { day_id: 'd0' } },
        { table: 'stops', id: 's2', base_version: 6, data: { position: 1 } },
      ]),
    )
    expect(await db.outbox.get('stops:s2')).toMatchObject({ base_version: 5, data: { day_id: 'd0', position: 1 } })
  })

  it('does nothing when it is no longer available', async () => {
    await db.days.update('d1', { version: 9 })
    expect(await runUndo(db, 'm1', applied(deleteS2))).toBe(false)
    expect(await db.outbox.count()).toBe(0)
  })

  it('rolls everything back when the second change fails inside a real Dexie write', async () => {
    const undo: ProposalApplied['undo'] = [
      { table: 'stops', id: 's2', base_version: 5, deleted: true, data: {} },
      { table: 'days', id: 'd1', base_version: 3, data: { title: 'Old' } },
    ]
    // A real Dexie write that fails: the updating hook throws while the days row is written.
    const fail = () => {
      throw new Error('quota')
    }
    db.days.hook('updating', fail)
    const listener = vi.fn()
    const off = onOutboxWrite(listener)
    await expect(runUndo(db, 'm1', applied(undo))).rejects.toThrow('quota')
    off()
    db.days.hook('updating').unsubscribe(fail)
    expect(await db.outbox.count()).toBe(0)
    expect((await db.stops.get('s2'))?.deleted_at).toBeNull()
    expect((await db.stops.get('s1'))?.position).toBe(0)
    expect((await db.days.get('d1'))?.title).toBe('Renamed')
    expect(await db.getMeta(undoMetaKey('m1'))).toBeUndefined()
    expect(listener).not.toHaveBeenCalled()
  })

  it('notifies outbox listeners once, after the transaction committed with all changes', async () => {
    const counts: number[] = []
    const off = onOutboxWrite(() => {
      void db.outbox.count().then((n) => counts.push(n))
    })
    const undo: ProposalApplied['undo'] = [
      { table: 'stops', id: 's2', base_version: 5, deleted: true, data: {} },
      { table: 'days', id: 'd1', base_version: 3, data: { title: 'Old' } },
    ]
    await runUndo(db, 'm1', applied(undo))
    await new Promise((r) => setTimeout(r, 20))
    off()
    expect(counts).toEqual([2])
  })
})

describe('undo that deletes appended days', () => {
  const plan: ProposalApplied['undo'] = [
    { table: 'stays', id: 'y1', base_version: 2, data: { nights: 1 } },
    { table: 'days', id: 'd2', base_version: 1, deleted: true, data: {} },
  ]
  const grown = (): ProposalApplied => ({ op_indexes: [0], undo: plan, days: [{ day_id: 'd2', version: 1, lodging_id: null, stops: [] }] })
  beforeEach(async () => {
    await db.days.put({ id: 'd2', trip_id: 't1', version: 1, lodging_id: null, position: 1, deleted_at: null } as SyncedRow)
    await db.stays.put({ id: 'y1', trip_id: 't1', version: 2, nights: 2, deleted_at: null } as SyncedRow)
  })

  it.each([
    ['journal_entries', { day_id: 'd2' }],
    ['day_absences', { trip_id: 't1', day_id: 'd2' }],
    ['private_notes', { trip_id: 't1', day_id: 'd2' }],
  ] as const)('is hidden once the day carries a row in %s', async (table, row) => {
    expect(await readUndoState(db, 'm1', grown())).toBe('available')
    await db.table(table).put({ id: 'x1', version: 1, deleted_at: null, ...row })
    expect(await readUndoState(db, 'm1', grown())).toBe('hidden')
    await db.table(table).update('x1', { deleted_at: '2026-01-01T00:00:00Z' })
    expect(await readUndoState(db, 'm1', grown())).toBe('available')
  })

  it.each([
    ['private_notes', { trip_id: 't1', stop_id: 's2' }],
    ['bookings', { trip_id: 't1', stop_id: 's2' }],
  ] as const)('is hidden once a stop it deletes has a row in %s', async (table, row) => {
    expect(await readUndoState(db, 'm1', applied(deleteS2))).toBe('available')
    await db.table(table).put({ id: 'x1', version: 1, deleted_at: null, ...row })
    expect(await readUndoState(db, 'm1', applied(deleteS2))).toBe('hidden')
  })

  it('works offline and marks the day delete with every change of the undo', async () => {
    expect(await runUndo(db, 'm1', grown())).toBe(true)
    expect((await db.days.get('d2'))?.deleted_at).toBeTruthy()
    expect(await db.outbox.get('days:d2')).toMatchObject({ deleted: true, data: { undo_with: ['stays:y1', 'days:d2'] } })
    expect((await db.outbox.get('stays:y1'))?.data).toEqual({ nights: 1 })
    expect(await readUndoState(db, 'm1', grown())).toBe('undone')
  })

  it('records on every entry what the undo wrote', async () => {
    await runUndo(db, 'm1', grown())
    expect((await db.outbox.get('stays:y1'))?.undo).toEqual({ group: 'm1', wrote: { nights: 1 }, deleted: false })
    expect((await db.outbox.get('days:d2'))?.undo).toMatchObject({ group: 'm1', deleted: true })
  })

  it('is not offered when the undo could not be sent in one push', async () => {
    const stops = Array.from({ length: 501 }, (_, i) => ({ table: 'stops', id: `new${i}`, base_version: null, data: {} }))
    expect(await readUndoState(db, 'm1', applied(stops))).toBe('hidden')
    expect(await readUndoState(db, 'm1', applied(stops.slice(1)))).toBe('available')
  })

  it('reads as refused once the server turned the delete down', async () => {
    await runUndo(db, 'm1', grown())
    await db.setMeta(undoRefusedKey('days:d2'), true)
    expect(await readUndoState(db, 'm1', grown())).toBe('refused')
  })

  it('reads as refused when only the group was marked (an undo without a guarded delete)', async () => {
    await runUndo(db, 'm1', grown())
    await db.setMeta(undoRefusedGroupKey('m1'), true)
    expect(await readUndoState(db, 'm1', grown())).toBe('refused')
  })

  it('can retry a refused undo once its rows are back and nothing was added, and still reads as refused', async () => {
    await runUndo(db, 'm1', applied(deleteS2))
    await db.outbox.clear()
    await db.stops.update('s2', { deleted_at: null })
    await db.setMeta(undoRefusedGroupKey('m1'), true)
    await db.setMeta(undoRefusedKey('stops:s2'), true)
    expect(await readUndoState(db, 'm1', applied(deleteS2))).toBe('refused')
    expect(await canRetryUndo(db, 'm1', applied(deleteS2))).toBe(true)
  })

  it.each(['forbidden', 'not_found'])('cannot retry an undo refused with %s', async (code) => {
    await runUndo(db, 'm1', applied(deleteS2))
    await db.outbox.clear()
    await db.stops.update('s2', { deleted_at: null })
    await db.setMeta(undoRefusedGroupKey('m1'), code)
    expect(await readUndoState(db, 'm1', applied(deleteS2))).toBe('refused')
    expect(await canRetryUndo(db, 'm1', applied(deleteS2))).toBe(false)
    expect(await runUndo(db, 'm1', applied(deleteS2))).toBe(false)
  })

  it('stays refused while the added content is still there', async () => {
    const plan: ProposalApplied['undo'] = [{ table: 'days', id: 'd2', base_version: 1, deleted: true, data: {} }]
    await db.days.put({ id: 'd2', trip_id: 't1', version: 1, position: 1, deleted_at: null } as SyncedRow)
    const base = applied(plan)
    const withD2 = { ...base, days: [...base.days, { day_id: 'd2', version: 1, lodging_id: null, stops: [] }] }
    await db.setMeta(undoMetaKey('m1'), true)
    await db.setMeta(undoRefusedGroupKey('m1'), true)
    await db.journal_entries.put({ id: 'j1', day_id: 'd2', version: 1, deleted_at: null } as SyncedRow)
    expect(await readUndoState(db, 'm1', withD2)).toBe('refused')
    expect(await canRetryUndo(db, 'm1', withD2)).toBe(false)
    expect(await runUndo(db, 'm1', withD2)).toBe(false)
    await db.journal_entries.update('j1', { deleted_at: '2026-01-01T00:00:00Z' })
    expect(await readUndoState(db, 'm1', withD2)).toBe('refused')
    expect(await canRetryUndo(db, 'm1', withD2)).toBe(true)
  })

  it('runs a retried undo and clears every refusal marker', async () => {
    await runUndo(db, 'm1', applied(deleteS2))
    await db.outbox.clear()
    await db.stops.update('s2', { deleted_at: null })
    await db.setMeta(undoRefusedGroupKey('m1'), true)
    await db.setMeta(undoRefusedKey('stops:s2'), true)
    expect(await runUndo(db, 'm1', applied(deleteS2))).toBe(true)
    expect(await db.getMeta(undoRefusedGroupKey('m1'))).toBeUndefined()
    expect(await db.getMeta(undoRefusedKey('stops:s2'))).toBeUndefined()
    expect(await db.outbox.get('stops:s2')).toMatchObject({ deleted: true })
    expect(await readUndoState(db, 'm1', applied(deleteS2))).toBe('undone')
  })
})
