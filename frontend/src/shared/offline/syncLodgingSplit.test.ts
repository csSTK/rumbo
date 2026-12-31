// Taking a middle night of a multi-night lodging: the real writer and the real push order. The server applies day
// changes one by one and refuses a step that leaves a lodging with non-consecutive days, so the day changes must go
// out farthest day first even when an earlier queued edit of one of those days keeps its old queue number.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('../../features/map/offlineTiles', () => ({ deleteTripTiles: vi.fn(async () => undefined) }))
vi.mock('./photoThumbs', () => ({ purgeTripPhotoThumbs: vi.fn(async () => undefined) }))

import { FakeSyncServer, type Change } from '../../../e2e/fixtures/syncServer'
import { RumboDb } from './db'
import { writeAddLodging, writeSetDayTitle, writeUpdateLodging } from '../../features/trips/local'
import { createSyncEngine, type SyncEngine } from './sync'
import { clearSyncErrors, setSyncBlocked } from './syncState'

const T = '00000000-0000-4000-8000-000000000001'
const PLACE = { id: 'p-camp', name: 'Camping', longitude: -9, latitude: 38, address: null, country_code: 'PT', timezone: null, category: null }

let db: RumboDb
let engine: SyncEngine
let server: FakeSyncServer
let n = 0
/** Every day change that carries a lodging_id, in the order the engine posted it. */
let sent: Change[] = []

beforeEach(async () => {
  n += 1
  db = new RumboDb(`lodging-split-${n}`)
  engine = createSyncEngine(db)
  clearSyncErrors()
  setSyncBlocked(false)
  server = new FakeSyncServer({ trip: { id: T, title: 'Coast' } })
  server.addPlace('p1', 'Lisbon', -9, 38)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const changes = (JSON.parse(init.body as string) as { changes: Change[] }).changes
        sent.push(...changes.filter((c) => c.table === 'days' && c.data && 'lodging_id' in c.data))
        return Response.json(server.push(changes))
      }
      return Response.json(server.pull())
    }),
  )
  sent = []
})

/** Five days d0..d4 whose lodgings are `layout` (null = none), synced to the device. */
async function seed(layout: (string | null)[]) {
  for (const id of new Set(layout.filter((l): l is string => l !== null))) server.addLodging(id, T, 'p1', { notes: 'n' })
  layout.forEach((l, i) => server.addDay(`d${i}`, T, i, null, l))
  await engine.syncNow()
}
const settle = async () => {
  for (let i = 0; i < 4 && (await db.outbox.count()) > 0; i++) await engine.syncNow()
}
const lodgingOf = (id: string) => server.days.find((d) => d.id === id)?.lodging_id
afterEach(async () => {
  engine.stop()
  vi.unstubAllGlobals()
  await db.delete()
})

describe('taking a middle night', () => {
  it('pushes the day changes farthest first although earlier queued edits of those days are older', async () => {
    await seed(['L1', 'L1', 'L1', 'L1', 'L1'])
    await writeSetDayTitle(db, 'd2', 'Beach')
    await writeSetDayTitle(db, 'd3', 'Market')
    await writeAddLodging(db, T, PLACE, ['d2'])
    await settle()
    expect(sent.map((c) => c.id)).toEqual(['d4', 'd3', 'd2'])
    // The edits made earlier still arrive with the lodging change.
    expect(server.days.find((d) => d.id === 'd2')?.title).toBe('Beach')
    expect(server.days.find((d) => d.id === 'd3')?.title).toBe('Market')
    expect([lodgingOf('d0'), lodgingOf('d1')]).toEqual(['L1', 'L1'])
    expect(lodgingOf('d3')).toBe(lodgingOf('d4'))
    expect(lodgingOf('d2')).not.toBe(lodgingOf('d3'))
  })

  it('extending a lodging forward pushes the nearest new night first', async () => {
    await seed(['L1', 'L1', null, null, null])
    await writeUpdateLodging(db, 'L1', { dayIds: ['d0', 'd1', 'd2', 'd3'] })
    await settle()
    expect(sent.map((c) => c.id)).toEqual(['d2', 'd3'])
    expect([0, 1, 2, 3, 4].map((i) => lodgingOf(`d${i}`))).toEqual(['L1', 'L1', 'L1', 'L1', null])
  })

  it('extending a lodging backward pushes the nearest new night first', async () => {
    await seed([null, null, null, 'L1', 'L1'])
    await writeUpdateLodging(db, 'L1', { dayIds: ['d1', 'd2', 'd3', 'd4'] })
    await settle()
    expect(sent.map((c) => c.id)).toEqual(['d2', 'd1'])
    expect([0, 1, 2, 3, 4].map((i) => lodgingOf(`d${i}`))).toEqual([null, 'L1', 'L1', 'L1', 'L1'])
  })

  it('a day taken from another lodging and attached to the end of a run goes through in order', async () => {
    await seed(['L1', 'L1', 'L2', 'L2', 'L2'])
    await writeUpdateLodging(db, 'L1', { dayIds: ['d0', 'd1', 'd2'] })
    await settle()
    expect(sent.map((c) => c.id)).toEqual(['d2'])
    expect([0, 1, 2, 3, 4].map((i) => lodgingOf(`d${i}`))).toEqual(['L1', 'L1', 'L1', 'L2', 'L2'])
  })

  it('shifting a lodging one night later releases and extends in a valid order', async () => {
    await seed(['L1', 'L1', null, null, null])
    await writeUpdateLodging(db, 'L1', { dayIds: ['d1', 'd2'] })
    await settle()
    expect([0, 1, 2, 3, 4].map((i) => lodgingOf(`d${i}`))).toEqual([null, 'L1', 'L1', null, null])
  })
})
