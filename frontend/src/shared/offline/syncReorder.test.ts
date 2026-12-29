// Own moves must end the same on the server as on the device: the real local writers and the real sync
// engine against the e2e fake server (which renumbers, bumps shifted rows and reports them like the backend).
// The proof against the real service is backend/tests/sync/test_sync_reorder_replay.py.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
vi.mock('../../features/map/offlineTiles', () => ({ deleteTripTiles: vi.fn(async () => undefined) }))
vi.mock('./photoThumbs', () => ({ purgeTripPhotoThumbs: vi.fn(async () => undefined) }))

import { FakeSyncServer, type Change } from '../../../e2e/fixtures/syncServer'
import { RumboDb } from './db'
import {
  writeAddStop,
  writeDeleteStop,
  writeMoveDay,
  writePatchStop,
  writeReorderStops,
} from '../../features/trips/local'
import { createSyncEngine, type SyncEngine } from './sync'
import { clearSyncErrors, getSyncErrors, setSyncBlocked } from './syncState'

const T = '00000000-0000-4000-8000-000000000001'
const PLACE = { id: 'p1', name: 'Lisbon', longitude: -9, latitude: 38, address: null, country_code: 'PT', timezone: null, category: null }

/** A seeded PRNG returning an integer below k (the same sequences on every run). */
function mulberry32(seed: number) {
  let a = seed
  return (k: number) => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * k)
  }
}

let db: RumboDb
let engine: SyncEngine
let server: FakeSyncServer
let n = 0
/** Runs once inside the next POST (an edit made while a push is on its way). */
let duringPush: (() => Promise<void>) | null = null

function serve() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const hook = duringPush
        duringPush = null
        await hook?.()
        return Response.json(server.push((JSON.parse(init.body as string) as { changes: Change[] }).changes))
      }
      return Response.json(server.pull())
    }),
  )
}

async function seed(stops: number, days = 1) {
  server = new FakeSyncServer({ trip: { id: T, title: 'Coast' } })
  server.addPlace('p1', 'Lisbon', -9, 38)
  for (let d = 0; d < days; d++) server.addDay(`d${d}`, T, d)
  for (let i = 0; i < stops; i++) server.addStop(`s${i}`, 'd0', i, 'p1')
  await engine.syncNow()
}

const localStops = async (day = 'd0') =>
  (await db.stops.where('day_id').equals(day).toArray())
    .filter((s) => !s.deleted_at)
    .sort((a, b) => (a.position as number) - (b.position as number))
    .map((s) => s.id)
const serverStops = (day = 'd0') => server.liveStops(day).map((s) => s.id as string)
const localDays = async () =>
  (await db.days.where('trip_id').equals(T).toArray())
    .filter((d) => !d.deleted_at)
    .sort((a, b) => (a.position as number) - (b.position as number))
    .map((d) => d.id)
const serverDays = () =>
  server.days
    .filter((d) => !d.deleted_at)
    .sort((a, b) => (a.position as number) - (b.position as number))
    .map((d) => d.id)

/** Pushes until nothing is left and checks that no change came back as a conflict or refusal. */
async function settle() {
  for (let i = 0; i < 4 && (await db.outbox.count()) > 0; i++) await engine.syncNow()
  expect(await db.outbox.toArray()).toEqual([])
  expect(getSyncErrors()).toEqual([])
}

beforeEach(() => {
  n += 1
  db = new RumboDb(`reorder-${n}`)
  engine = createSyncEngine(db)
  duringPush = null
  clearSyncErrors()
  setSyncBlocked(false)
  serve()
})
afterEach(async () => {
  engine.stop()
  vi.unstubAllGlobals()
  await db.delete()
})

describe('stop order', () => {
  it('Optimise order of 5 stops lands exactly the proposed order offline', async () => {
    await seed(5)
    const proposed = ['s0', 's4', 's2', 's3', 's1']
    await writeReorderStops(db, proposed)
    expect(await localStops()).toEqual(proposed)
    await settle()
    expect(serverStops()).toEqual(proposed)
    expect(await localStops()).toEqual(proposed)
  })

  it('reversing 4 stops lands the reverse order', async () => {
    await seed(4)
    await writeReorderStops(db, ['s3', 's2', 's1', 's0'])
    await settle()
    expect(serverStops()).toEqual(['s3', 's2', 's1', 's0'])
  })

  it('Optimise order applied online while a first push is on its way ends in the proposed order', async () => {
    await seed(5)
    await writePatchStop(db, 's4', { position: 0 })
    duringPush = () => writeReorderStops(db, ['s3', 's4', 's1', 's2', 's0'])
    await engine.syncNow()
    await settle()
    expect(serverStops()).toEqual(['s3', 's4', 's1', 's2', 's0'])
    expect(await localStops()).toEqual(serverStops())
  })

  it('two quick drags online end in the local order', async () => {
    await seed(4)
    await writePatchStop(db, 's3', { position: 0 })
    duringPush = () => writePatchStop(db, 's2', { position: 1 })
    await engine.syncNow()
    await settle()
    expect(serverStops()).toEqual(['s3', 's2', 's0', 's1'])
    expect(await localStops()).toEqual(serverStops())
  })

  it('a drag and a note on the neighbour offline both land', async () => {
    await seed(3)
    await writePatchStop(db, 's0', { position: 2 })
    await writePatchStop(db, 's1', { notes: 'hi' })
    await settle()
    expect(serverStops()).toEqual(['s1', 's2', 's0'])
    expect(server.stops.find((s) => s.id === 's1')?.notes).toBe('hi')
  })

  it('add a stop, delete the first, drag the new one second offline', async () => {
    await seed(3)
    const added = await writeAddStop(db, 'd0', PLACE)
    await writeDeleteStop(db, 's0')
    await writePatchStop(db, added, { position: 1 })
    const local = await localStops()
    expect(local).toEqual(['s1', added, 's2'])
    await settle()
    expect(serverStops()).toEqual(local)
  })

  it('a stop added at a position and a note on its shifted neighbour offline both land', async () => {
    await seed(3)
    const added = await writeAddStop(db, 'd0', PLACE)
    await writePatchStop(db, added, { position: 0 })
    await writePatchStop(db, 's1', { notes: 'later' })
    await settle()
    expect(serverStops()).toEqual([added, 's0', 's1', 's2'])
    expect(server.stops.find((s) => s.id === 's1')?.notes).toBe('later')
  })

  it('a foreign edit of a stop I also changed still conflicts', async () => {
    await seed(3)
    await writePatchStop(db, 's1', { notes: 'mine' })
    const theirs = server.stops.find((s) => s.id === 's1')!
    theirs.notes = 'theirs'
    theirs.version += 1
    await engine.syncNow()
    expect((await db.outbox.get('stops:s1'))?.conflict).toBeDefined()
    expect(server.stops.find((s) => s.id === 's1')?.notes).toBe('theirs')
  })

  it('a foreign edit of a neighbour I only shifted does not conflict', async () => {
    await seed(3)
    await writePatchStop(db, 's2', { position: 0 })
    const theirs = server.stops.find((s) => s.id === 's0')!
    theirs.notes = 'theirs'
    theirs.version += 1
    await settle()
    expect(serverStops()).toEqual(['s2', 's0', 's1'])
    expect(server.stops.find((s) => s.id === 's0')?.notes).toBe('theirs')
  })

  it('any 3 to 5 offline or online stop edits end in the local order (property)', async () => {
    const rand = mulberry32(7)
    for (let run = 0; run < 80; run++) {
      engine.stop()
      await db.delete()
      db = new RumboDb(`reorder-prop-${n}-${run}`)
      engine = createSyncEngine(db)
      await seed(4)
      const steps = 3 + rand(3)
      const syncAfter = rand(steps + 1) // 0..steps: how many edits are made before an online push
      const log: string[] = []
      for (let step = 0; step < steps; step++) {
        if (step === syncAfter && step > 0) await engine.syncNow()
        const live = await localStops()
        const pick = live[rand(live.length)]
        const op = rand(5)
        if (op <= 1) {
          const to = rand(live.length)
          log.push(`move ${pick}->${to}`)
          await writePatchStop(db, pick, { position: to })
        } else if (op === 2 && live.length > 2) {
          log.push(`delete ${pick}`)
          await writeDeleteStop(db, pick)
        } else if (op === 3) {
          log.push(`add@${rand(live.length + 1)}`)
          const id = await writeAddStop(db, 'd0', PLACE)
          await writePatchStop(db, id, { position: rand(live.length + 1) })
        } else {
          log.push(`note ${pick}`)
          await writePatchStop(db, pick, { notes: `n${step}` })
        }
      }
      const local = await localStops()
      await settle()
      expect(serverStops(), log.join(', ')).toEqual(local)
      expect(await localStops(), log.join(', ')).toEqual(local)
    }
  }, 120_000)
})

describe('day order', () => {
  it('any 2 to 3 offline day moves end in the local order (property)', async () => {
    const rand = mulberry32(11)
    for (let run = 0; run < 40; run++) {
      engine.stop()
      await db.delete()
      db = new RumboDb(`reorder-days-${n}-${run}`)
      engine = createSyncEngine(db)
      await seed(0, 4)
      const log: string[] = []
      for (let step = 0, steps = 2 + rand(2); step < steps; step++) {
        const days = await localDays()
        const pick = days[rand(days.length)]
        const to = rand(days.length)
        log.push(`${pick}->${to}`)
        await writeMoveDay(db, pick, to)
      }
      const local = await localDays()
      await settle()
      expect(serverDays(), log.join(', ')).toEqual(local)
      expect(await localDays(), log.join(', ')).toEqual(local)
    }
  }, 120_000)

  it('move A one later, then D to the front, offline', async () => {
    await seed(0, 4)
    await writeMoveDay(db, 'd0', 1)
    await writeMoveDay(db, 'd3', 0)
    const local = await localDays()
    expect(local).toEqual(['d3', 'd1', 'd0', 'd2'])
    await settle()
    expect(serverDays()).toEqual(local)
  })

  it('move A two later, then D to the front, offline', async () => {
    await seed(0, 4)
    await writeMoveDay(db, 'd0', 2)
    await writeMoveDay(db, 'd3', 0)
    const local = await localDays()
    await settle()
    expect(serverDays()).toEqual(local)
  })
})
