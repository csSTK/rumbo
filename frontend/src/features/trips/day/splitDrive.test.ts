import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RumboDb } from '../../../shared/offline/db'
import { enqueueChange } from '../../../shared/offline/outbox'
import { createSyncEngine } from '../../../shared/offline/sync'
import { readDays } from '../local'
import { assignParts, readSplitUndoState, splitParts, writeSplitDrive, writeUndoSplitDrive } from './splitDrive'
import type { OvernightSuggestions } from './splitDriveTypes'

const T = 'trip-1'
const NOW = '2026-12-01T10:00:00Z'
let db: RumboDb

const place = (id: string) => ({
  id,
  name: `Place ${id}`,
  longitude: -3,
  latitude: 40,
  address: null,
  country_code: 'ES',
  timezone: 'Europe/Madrid',
  category: 'hotel',
  bbox: null,
})
const candidate = (id: string) => ({ place: place(id), category: 'hotel', distance_m: 1000, services: null, has_charger_nearby: false })
const suggestion = (): OvernightSuggestions => ({
  travel_style: 'road_trip',
  limit_minutes: 480,
  total_minutes: 1300,
  nights: [
    { index: 1, longitude: -3, latitude: 40, drive_minutes: 430, stop_ids: ['a'], candidates: [candidate('c1'), candidate('c1b')] },
    { index: 2, longitude: -4, latitude: 41, drive_minutes: 430, stop_ids: ['b', 'c'], candidates: [candidate('c2')] },
  ],
  last_part_minutes: 440,
  last_part_stop_ids: ['d'],
})

const stopRow = (id: string, day_id: string, position: number) => ({
  id,
  version: 3,
  day_id,
  place_id: `sp-${id}`,
  position,
  kind: 'sight',
  planned_arrival: null,
  planned_departure: null,
  duration_minutes: null,
  notes: null,
  source: 'manual',
  deleted_at: null,
})
const dayRow = (id: string, position: number, extra: Record<string, unknown> = {}) => ({
  id,
  version: 2,
  trip_id: T,
  position,
  title: null,
  notes: null,
  overnight_stop_id: null,
  stay_id: 'stay-1',
  lodging_id: null,
  deleted_at: null,
  ...extra,
})

async function seed(extra: { start?: string | null; lodgingOnD2?: boolean } = {}) {
  const dated = extra.start !== null
  await db.setMeta('cursor', 'c')
  await db.trips.put({ id: T, version: 4, title: 'Trip', start_date: dated ? '2026-12-01' : null, end_date: dated ? '2026-12-03' : null, deleted_at: null })
  await db.memberships.put({ trip_id: T, role: 'editor' })
  await db.stays.put({ id: 'stay-1', version: 5, trip_id: T, place_id: 'sp-a', position: 0, nights: 3, notes: null, deleted_at: null })
  await db.lodgings.put({ id: 'L1', version: 6, trip_id: T, place_id: 'sp-a', booking_id: null, notes: null, deleted_at: null })
  await db.days.bulkPut([
    dayRow('d1', 0, { lodging_id: 'L1', overnight_stop_id: 'e' }),
    dayRow('d2', 1, { lodging_id: extra.lodgingOnD2 ? 'L1' : null }),
    dayRow('d3', 2),
  ])
  await db.places.bulkPut(['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((p) => ({ id: `sp-${p}`, version: 1, name: p, longitude: 0, latitude: 0, country_code: 'ES', deleted_at: null })))
  // d: listed in the last part; e: listed nowhere (a 0 s leg), joins d's part.
  await db.stops.bulkPut([stopRow('a', 'd1', 0), stopRow('b', 'd1', 1), stopRow('c', 'd1', 2), stopRow('d', 'd1', 3), stopRow('e', 'd1', 4), stopRow('f', 'd2', 0), stopRow('g', 'd3', 0)])
}

async function snapshot() {
  return {
    days: await db.days.orderBy('id').toArray(),
    stops: await db.stops.orderBy('id').toArray(),
    lodgings: await db.lodgings.orderBy('id').toArray(),
    trips: await db.trips.toArray(),
    stays: await db.stays.toArray(),
    outbox: (await db.outbox.toArray()).map(({ key, base_version, deleted }) => ({ key, base_version, deleted })).sort((x, y) => x.key.localeCompare(y.key)),
  }
}

beforeEach(async () => {
  db = new RumboDb(`split-${Math.random()}`)
  await seed()
})

describe('assignParts', () => {
  it('puts stops in no list into the part of the stop before them (the first one into part 1)', () => {
    expect(assignParts(['x', 'a', 'b', 'c', 'd', 'e'], suggestion())).toEqual([0, 0, 1, 1, 2, 2])
  })
  it('never lets the part go back, so each part is a contiguous run', () => {
    expect(assignParts(['b', 'a', 'd'], suggestion())).toEqual([1, 1, 2])
  })
  it('lists the parts with their approximate minutes', () => {
    expect(splitParts(suggestion()).map((p) => [p.part, p.minutes])).toEqual([[1, 430], [2, 430], [3, 440]])
  })
})

describe('writeSplitDrive', () => {
  it('splits day 1 into 3 parts: new days, shifted days, stay and trip end, stops, sleep stops, lodgings', async () => {
    const result = await writeSplitDrive(db, T, 'd1', suggestion())
    expect(result.status).toBe('applied')
    if (result.status !== 'applied') return
    const [n1, n2] = result.newDayIds

    const days = await readDays(db, T)
    expect(days.map((d) => d.id)).toEqual(['d1', n1, n2, 'd2', 'd3'])
    expect(days.map((d) => d.position)).toEqual([0, 1, 2, 3, 4])
    expect(days.map((d) => d.stay_id)).toEqual(Array(5).fill('stay-1'))
    expect((await db.trips.get(T))!.end_date).toBe('2026-12-05')
    expect((await db.stays.get('stay-1'))!.nights).toBe(5)

    // Stops: ids kept, in order; sleep stops last on parts 1-2 at the picked places.
    expect(days[0].stops.map((s) => [s.id === 'a' ? 'a' : s.kind, s.place_id ?? s.place.id])).toEqual([['a', 'sp-a'], ['sleep', 'c1']])
    expect(days[1].stops.map((s) => s.id).slice(0, 2)).toEqual(['b', 'c'])
    expect(days[1].stops.map((s) => s.kind)).toEqual(['sight', 'sight', 'sleep'])
    expect(days[1].stops[2].place.id).toBe('c2')
    expect(days[2].stops.map((s) => s.id)).toEqual(['d', 'e'])
    expect(days[2].stops.map((s) => s.position)).toEqual([0, 1])
    expect(days[3].stops.map((s) => s.id)).toEqual(['f'])

    // Day 1 keeps the old lodging row, now at part 1's picked place; night 2 has a new lodging; the last part gets a fresh
    // row with the old place and notes (the server forbids moving a lodging day by day). The overnight stop sits on the last part.
    expect(days[0].lodging_id).toBe('L1')
    expect((await db.lodgings.get('L1'))!.place_id).toBe('c1')
    const l2 = days[1].lodging_id!
    const last = days[2].lodging_id!
    expect(new Set([l2, last, 'L1']).size).toBe(3)
    expect((await db.lodgings.get(l2))!.place_id).toBe('c2')
    expect(await db.lodgings.get(last)).toMatchObject({ place_id: 'sp-a', notes: null, booking_id: null, trip_id: T })
    expect(days[0].overnight_stop_id).toBeNull()
    expect(days[2].overnight_stop_id).toBe('e')

    // The outbox holds the creates and updates.
    const out = new Map((await db.outbox.toArray()).map((e) => [e.key, e]))
    for (const id of [n1, n2]) expect(out.get(`days:${id}`)!.base_version).toBeNull()
    expect(out.get(`days:d2`)!.data).toMatchObject({ position: 3 })
    expect(out.get(`days:d3`)!.data).toMatchObject({ position: 4 })
    expect(out.get(`lodgings:${l2}`)!.base_version).toBeNull()
    expect(out.get(`lodgings:${last}`)!.base_version).toBeNull()
    expect(out.get('lodgings:L1')!.data).toEqual({ place_id: 'c1', booking_id: null, notes: null })
    // Moved stops are queued last first, each at the front of its target (the server shifts the ones behind).
    expect(out.get(`stops:b`)!.data).toEqual({ day_id: n1, position: 0 })
    expect(out.get(`stops:e`)!.seq!).toBeLessThan(out.get(`stops:b`)!.seq!)
    expect((await db.stops.get('b'))!.position).toBe(0)
    expect((await db.stops.get('c'))!.position).toBe(1)
    expect(out.get(`days:${n2}`)!.data).toMatchObject({ lodging_id: last })
    expect(out.get('days:d1')!.data.lodging_id).toBeUndefined()
    expect(out.get('stays:stay-1')!.data).toMatchObject({ nights: 5 })
    expect(out.get(`trips:${T}`)!.data).toMatchObject({ end_date: '2026-12-05' })
    const sleepIds = [days[0].stops[1].id, days[1].stops[2].id]
    for (const id of sleepIds) expect(out.get(`stops:${id}`)!.base_version).toBeNull()
  })

  it('uses the picked candidate of a night', async () => {
    const result = await writeSplitDrive(db, T, 'd1', suggestion(), [1, 0])
    expect(result.status).toBe('applied')
    expect((await readDays(db, T))[0].stops.at(-1)!.place.id).toBe('c1b')
  })

  it('shifts positions only on a trip without a start date', async () => {
    db = new RumboDb(`split-${Math.random()}`)
    await seed({ start: null })
    await writeSplitDrive(db, T, 'd1', suggestion())
    expect((await readDays(db, T)).map((d) => d.position)).toEqual([0, 1, 2, 3, 4])
    expect((await db.trips.get(T))!.end_date).toBeNull()
    expect(await db.outbox.get(`trips:${T}`)).toBeUndefined()
  })

  it('refuses without writing when the lodging also covers the day before', async () => {
    await db.days.update('d1', { lodging_id: null })
    await db.days.update('d2', { lodging_id: 'L1' })
    await db.days.update('d3', { lodging_id: 'L1' })
    // Split d3? its lodging also covers d2
    const before = await snapshot()
    const result = await writeSplitDrive(db, T, 'd3', suggestion())
    expect(result).toEqual({ status: 'refused', reason: 'lodging_spans_previous_day' })
    expect(await snapshot()).toEqual(before)
    expect(await db.getMeta('splitDriveUndo:d3')).toBeUndefined()
  })

  it('refuses a night without candidates and a viewer', async () => {
    const s = suggestion()
    s.nights[1].candidates = []
    expect(await writeSplitDrive(db, T, 'd1', s)).toEqual({ status: 'refused', reason: 'no_candidate' })
    await db.memberships.put({ trip_id: T, role: 'viewer' })
    await expect(writeSplitDrive(db, T, 'd1', suggestion())).rejects.toThrow()
    expect(await db.outbox.count()).toBe(0)
  })

  it('works offline without any network call', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    try {
      expect((await writeSplitDrive(db, T, 'd1', suggestion())).status).toBe('applied')
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
    }
  })
})

describe('undo', () => {
  it('restores days, stops, lodgings, trip and stay rows exactly and leaves nothing to send for new rows', async () => {
    const before = await snapshot()
    await writeSplitDrive(db, T, 'd1', suggestion())
    expect(await readSplitUndoState(db, 'd1')).toBe('available')
    expect(await writeUndoSplitDrive(db, 'd1')).toBe(true)
    const after = await snapshot()
    expect(after.days).toEqual(before.days)
    expect(after.stops).toEqual(before.stops)
    expect(after.lodgings).toEqual(before.lodgings)
    expect(after.trips).toEqual(before.trips)
    expect(after.stays).toEqual(before.stays)
    // The apply never synced: every created row is forgotten and every row equals the server's again, so nothing is left to push.
    expect(after.outbox).toEqual([])
    expect(await readSplitUndoState(db, 'd1')).toBe('hidden')
    expect(await writeUndoSplitDrive(db, 'd1')).toBe(false)
  })

  it('is hidden after another edit to a touched row, and then changes nothing', async () => {
    await writeSplitDrive(db, T, 'd1', suggestion())
    await enqueueChange(db, 'stops', 'b', { notes: 'edited' })
    expect(await readSplitUndoState(db, 'd1')).toBe('hidden')
    const before = await snapshot()
    expect(await writeUndoSplitDrive(db, 'd1')).toBe(false)
    expect(await snapshot()).toEqual(before)
  })
})

/** The server's answer to the apply push: every queued row is acknowledged (versions bump, creates get version 1). */
async function acknowledge() {
  for (const e of await db.outbox.toArray()) {
    const row = await db.table(e.table).get(e.id)
    if (row) await db.table(e.table).put({ ...row, version: (e.base_version ?? 0) + 1 })
    await db.outbox.delete(e.key)
  }
}

describe('after the apply synced', () => {
  it('still offers Undo and queues it so the server order is safe', async () => {
    const before = await snapshot()
    const result = await writeSplitDrive(db, T, 'd1', suggestion())
    if (result.status !== 'applied') throw new Error('refused')
    const [n1, n2] = result.newDayIds
    const created = [...(await db.stops.toArray())].filter((x) => x.kind === 'sleep').map((x) => x.id)
    await acknowledge()
    expect(await readSplitUndoState(db, 'd1')).toBe('available')

    expect(await writeUndoSplitDrive(db, 'd1')).toBe(true)
    const out = new Map((await db.outbox.toArray()).map((e) => [e.key, e]))
    // Sleep stops deleted, the other stops back on day 1 behind what stayed (push position 1), last stop first.
    for (const id of created) expect(out.get(`stops:${id}`)).toMatchObject({ deleted: true })
    expect(['e', 'd', 'c', 'b'].map((id) => out.get(`stops:${id}`)!.seq!)).toEqual(
      [...['e', 'd', 'c', 'b'].map((id) => out.get(`stops:${id}`)!.seq!)].sort((x, y) => x - y),
    )
    for (const id of ['b', 'c', 'd', 'e']) expect(out.get(`stops:${id}`)!.data).toEqual({ day_id: 'd1', position: 1 })
    // The new days go (the push may meet a bumped version: rebase once), their lodgings too (after the days); day 1 gets its overnight stop back and the old lodging row its data.
    for (const id of [n1, n2]) expect(out.get(`days:${id}`)).toMatchObject({ deleted: true, rebaseOnConflict: true })
    // Photos and tracks are online only: the server judges them, so the delete is marked for its refusal.
    for (const id of [n1, n2]) expect(out.get(`days:${id}`)!.data).toEqual({ undo_guard: true })
    expect(out.get('days:d1')!.data).toEqual({ overnight_stop_id: 'e' })
    expect(out.get('lodgings:L1')!.data).toEqual({ place_id: 'sp-a', booking_id: null, notes: null })
    // Steps: the stops first; the day entries after the stops; the lodging deletes after the days.
    expect(out.get(`days:${n1}`)!.after).toEqual(['stops:b', 'stops:c', 'stops:d', 'stops:e'])
    expect(out.get('days:d1')!.after).toEqual(['stops:b', 'stops:c', 'stops:d', 'stops:e'])
    for (const [k, e] of out) if (k.startsWith('lodgings:') && e.deleted) expect(e.after).toEqual(expect.arrayContaining([`days:${n1}`, `days:${n2}`, 'days:d1']))
    expect(out.get('days:d2')!.data).toEqual({ position: 1 })
    expect(out.get('stays:stay-1')!.data).toEqual({ nights: 3 })
    expect(out.get(`trips:${T}`)!.data).toEqual({ end_date: '2026-12-03' })
    expect([...out.keys()].filter((k) => k.startsWith('lodgings:') && out.get(k)!.deleted).length).toBe(2)
    // The server derives nights and end date from the day deletes: the restores wait for them.
    for (const k of ['stays:stay-1', `trips:${T}`]) expect(out.get(k)!.after).toEqual([`days:${n1}`, `days:${n2}`])
    // Local rows are back as before (apart from versions the server bumped).
    const after = await snapshot()
    const strip = (rows: Record<string, unknown>[]) => rows.map(({ version: _v, ...r }) => r)
    expect(strip(after.stops.filter((x) => !x.deleted_at))).toEqual(strip(before.stops))
    expect(strip(after.days.filter((x) => !x.deleted_at))).toEqual(strip(before.days))
  })

  it('is hidden after an edit queued here or pulled from the server in a written column', async () => {
    await writeSplitDrive(db, T, 'd1', suggestion())
    await acknowledge()
    expect(await readSplitUndoState(db, 'd1')).toBe('available')
    // Pulled: another member moved stop b.
    await db.stops.update('b', { position: 5, version: 9 })
    expect(await readSplitUndoState(db, 'd1')).toBe('hidden')
    await db.stops.update('b', { position: 0 })
    expect(await readSplitUndoState(db, 'd1')).toBe('available')
    // Queued here.
    await enqueueChange(db, 'stops', 'c', { notes: 'mine' })
    expect(await readSplitUndoState(db, 'd1')).toBe('hidden')
  })

  it('is hidden when the server tombstoned a touched row', async () => {
    const result = await writeSplitDrive(db, T, 'd1', suggestion())
    if (result.status !== 'applied') throw new Error('refused')
    await acknowledge()
    await db.days.update(result.newDayIds[0], { deleted_at: NOW })
    expect(await readSplitUndoState(db, 'd1')).toBe('hidden')
  })
})

describe('Undo with foreign content on a created day', () => {
  async function applied() {
    const result = await writeSplitDrive(db, T, 'd1', suggestion())
    if (result.status !== 'applied') throw new Error('refused')
    await acknowledge()
    expect(await readSplitUndoState(db, 'd1')).toBe('available')
    return result.newDayIds[0]
  }
  it('is hidden when someone renamed the day', async () => {
    const n1 = await applied()
    await db.days.update(n1, { title: 'Theirs' })
    expect(await readSplitUndoState(db, 'd1')).toBe('hidden')
  })
  it('is hidden when someone added a stop to it', async () => {
    const n1 = await applied()
    await db.stops.put({ ...stopRow('x', n1, 9), version: 1 })
    expect(await readSplitUndoState(db, 'd1')).toBe('hidden')
  })
  it('is hidden when it has a journal entry or an absence', async () => {
    const n1 = await applied()
    await db.journal_entries.put({ id: 'j1', version: 1, day_id: n1, deleted_at: null })
    expect(await readSplitUndoState(db, 'd1')).toBe('hidden')
    await db.journal_entries.clear()
    expect(await readSplitUndoState(db, 'd1')).toBe('available')
    await db.day_absences.put({ id: 'ab', version: 1, trip_id: T, day_id: n1, user_id: 'u', deleted_at: null })
    expect(await readSplitUndoState(db, 'd1')).toBe('hidden')
  })
  it('is hidden when someone left a private note on it', async () => {
    const n1 = await applied()
    await db.private_notes.put({ id: 'pn', version: 1, trip_id: T, day_id: n1, stop_id: null, deleted_at: null })
    expect(await readSplitUndoState(db, 'd1')).toBe('hidden')
  })
})

describe('lodging and overnight stop', () => {
  it('gives the last part and the next day a fresh copy of a lodging that covers the split day and the next one, so they stay consecutive', async () => {
    db = new RumboDb(`split-${Math.random()}`)
    await seed({ lodgingOnD2: true })
    await db.lodgings.update('L1', { notes: 'keep me', booking_id: 'bk1' })
    const result = await writeSplitDrive(db, T, 'd1', suggestion())
    if (result.status !== 'applied') throw new Error('refused')
    const days = await readDays(db, T)
    expect(days.map((d) => d.id)).toEqual(['d1', ...result.newDayIds, 'd2', 'd3'])
    const last = days[2].lodging_id!
    expect(days[3].lodging_id).toBe(last)
    expect(last).not.toBe('L1')
    expect(await db.lodgings.get(last)).toMatchObject({ place_id: 'sp-a', notes: 'keep me', booking_id: 'bk1' })
    expect(await db.lodgings.get('L1')).toMatchObject({ place_id: 'c1', notes: null, booking_id: null })
    expect(days.map((d) => d.lodging_id === last)).toEqual([false, false, true, true, false])
    // Day 1 is never re-pointed: the old row is never emptied.
    const out = new Map((await db.outbox.toArray()).map((e) => [e.key, e]))
    expect(out.get('days:d1')!.data.lodging_id).toBeUndefined()
    expect(out.get('days:d2')!.data).toMatchObject({ lodging_id: last })
    // Undo gives the old lodging row and its days back.
    expect(await writeUndoSplitDrive(db, 'd1')).toBe(true)
    expect(await db.lodgings.get('L1')).toMatchObject({ place_id: 'sp-a', notes: 'keep me', booking_id: 'bk1' })
    expect((await db.days.get('d2'))!.lodging_id).toBe('L1')
  })

  it('keeps the overnight stop on the day that holds that stop (the last part here), and clears it on the split day', async () => {
    const result = await writeSplitDrive(db, T, 'd1', suggestion())
    if (result.status !== 'applied') throw new Error('refused')
    const days = await readDays(db, T)
    expect(days[0].overnight_stop_id).toBeNull()
    expect(days[2].overnight_stop_id).toBe('e')
    expect(days[2].stops.map((x) => x.id)).toContain('e')
  })

  it('leaves the overnight stop on the split day when that stop stays in part 1', async () => {
    await db.days.update('d1', { overnight_stop_id: 'a' })
    await writeSplitDrive(db, T, 'd1', suggestion())
    expect((await db.days.get('d1'))!.overnight_stop_id).toBe('a')
  })
})

describe('records of deleted days', () => {
  const keys = async () => (await db.meta.toArray()).map((m) => m.key).filter((k) => k.startsWith('splitDrive')).sort()
  const second = async () => {
    await db.days.put(dayRow('x1', 5))
    await writeSplitDrive(db, T, 'x1', { ...suggestion(), nights: [suggestion().nights[0]], last_part_stop_ids: [] })
  }

  it('a new split removes the records of a deleted day and of a day sync removed', async () => {
    await writeSplitDrive(db, T, 'd1', suggestion())
    await db.days.update('d1', { deleted_at: NOW })
    await second()
    expect(await keys()).not.toContain('splitDriveHold:d1')
    expect(await keys()).not.toContain('splitDriveUndo:d1')
    await db.days.delete('x1')
    await db.days.put(dayRow('y1', 6))
    await writeSplitDrive(db, T, 'y1', { ...suggestion(), nights: [suggestion().nights[0]], last_part_stop_ids: [] })
    expect(await keys()).not.toContain('splitDriveUndo:x1')
    expect(await keys()).toContain('splitDriveUndo:y1')
  })

  it('removes the records of days gone with their trip, and keeps an existing unsynced day', async () => {
    await writeSplitDrive(db, T, 'd1', suggestion())
    await db.days.bulkDelete(['d1', 'd2', 'd3'])
    await db.trips.delete(T)
    await db.trips.put({ id: 'trip-2', version: 1, title: 'Two', start_date: null, end_date: null, deleted_at: null })
    await db.memberships.put({ trip_id: 'trip-2', role: 'editor' })
    await db.days.put({ ...dayRow('z1', 0), trip_id: 'trip-2', stay_id: null })
    await db.places.put({ id: 'sp-z', version: 1, name: 'z', longitude: 0, latitude: 0, country_code: 'ES', deleted_at: null })
    await db.stops.put(stopRow('z', 'z1', 0))
    await writeSplitDrive(db, 'trip-2', 'z1', { ...suggestion(), nights: [suggestion().nights[0]], last_part_stop_ids: [], last_part_minutes: 100 })
    expect(await keys()).toEqual(['splitDriveHold:z1', 'splitDriveUndo:z1'])
  })

  it('keeps the records of a day that exists, even unsynced', async () => {
    await writeSplitDrive(db, T, 'd1', suggestion())
    await second()
    expect(await keys()).toEqual(expect.arrayContaining(['splitDriveHold:d1', 'splitDriveUndo:d1']))
  })
})

describe('Undo against the server', () => {
  type Change = { table: string; id: string; data: Record<string, unknown>; deleted: boolean }

  /** Split, synced, undone; then one sync in which the server refuses the deletes of `refused` (indexes into the new days). */
  async function syncUndo(refused: number[], meanwhile?: () => Promise<unknown>) {
    const result = await writeSplitDrive(db, T, 'd1', suggestion())
    if (result.status !== 'applied') throw new Error('refused')
    await acknowledge()
    await writeUndoSplitDrive(db, 'd1')
    await meanwhile?.()
    const doomed = refused.map((i) => result.newDayIds[i])
    const rounds: Change[][] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method !== 'POST') {
          return Response.json({ cursor: NOW, memberships: [{ trip_id: T, role: 'editor' }], trips: [], days: [], stops: [], places: [], route_legs: [] })
        }
        const { changes } = JSON.parse(init.body as string) as { changes: Change[] }
        rounds.push(changes)
        const results = await Promise.all(
          changes.map(async (c) => {
            if (c.table === 'days' && doomed.includes(c.id)) return { table: c.table, id: c.id, status: 'rejected', code: 'split_undo_has_content' }
            const row = (await db.table(c.table).get(c.id)) as { version?: number }
            return { table: c.table, id: c.id, status: 'applied', row: { ...row, ...c.data, version: (row.version ?? 0) + 1, deleted_at: c.deleted ? NOW : null } }
          }),
        )
        return Response.json({ results })
      }),
    )
    const engine = createSyncEngine(db)
    try {
      await engine.syncNow()
    } finally {
      engine.stop()
      vi.unstubAllGlobals()
    }
    return { rounds, sent: rounds.flat() }
  }

  it.each([[[0, 1]], [[1]]])('keeps the stay nights and end date when day deletes %j are refused', async (refused) => {
    const { sent } = await syncUndo(refused)
    expect(sent.filter((c) => c.table === 'stays' || c.table === 'trips')).toEqual([])
    expect((await db.stays.get('stay-1'))!.nights).toBe(5)
    expect((await db.trips.get(T))!.end_date).toBe('2026-12-05')
    expect(await db.outbox.get('stays:stay-1')).toBeUndefined()
    expect(await db.outbox.get(`trips:${T}`)).toBeUndefined()
  })

  it('still sends an edit made to the trip meanwhile, without the void end date', async () => {
    const { sent } = await syncUndo([0], () => enqueueChange(db, 'trips', T, { title: 'Renamed' }))
    expect(sent.filter((c) => c.table === 'trips').map((c) => c.data)).toEqual([{ title: 'Renamed' }])
    expect(await db.trips.get(T)).toMatchObject({ title: 'Renamed', end_date: '2026-12-05' })
  })

  it('sends the stay and trip restores after the accepted day deletes, without conflicts', async () => {
    const { rounds } = await syncUndo([])
    const round = (table: string, deleted: boolean) => rounds.findIndex((r) => r.some((c) => c.table === table && c.deleted === deleted))
    expect(round('stays', false)).toBeGreaterThan(round('days', true))
    expect(round('trips', false)).toBeGreaterThan(round('days', true))
    expect(await db.outbox.count()).toBe(0)
    expect((await db.stays.get('stay-1'))!.nights).toBe(3)
    expect((await db.trips.get(T))!.end_date).toBe('2026-12-03')
  })
})
