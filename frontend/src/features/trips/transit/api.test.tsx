import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../../shared/api/apiFetch'
import { db } from '../../../shared/offline/db'
import {
  type TransitPlan,
  departureFor,
  readTransitTime,
  purgeTransitMeta,
  transitConfigMetaKey,
  transitMetaKey,
  transitPlanQuery,
  transitTimeMetaKey,
  useTransitAvailable,
  writeTransitTime,
} from './api'

const plan: TransitPlan = {
  status: 'ok',
  departure: '2026-11-25T09:05:00+01:00',
  arrival: '2026-11-25T09:30:00+01:00',
  duration_s: 1500,
  transfers: 0,
  parts: [],
  sources_url: 'https://transitous.org',
}
const AT = '2026-11-25T09:00:00+01:00'
const read = (at = AT) => new QueryClient().fetchQuery({ ...transitPlanQuery('t1', 's1', 's2', at), retry: false })
const online = (body: unknown) => vi.stubGlobal('fetch', vi.fn(async () => Response.json(body)))
const offline = () => vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline') }))
const status = (code: number) =>
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ code: 'x', message: 'no' }, { status: code })))

afterEach(async () => {
  vi.unstubAllGlobals()
  await db.clearAll()
})

describe('transitPlanQuery', () => {
  it('stores the plan under the leg key with the requested time and fetch time', async () => {
    online(plan)
    const got = await read()
    expect(got.fromCache).toBeUndefined()
    const stored = await db.getMeta<{ at: string; fetchedAt: string; status: string }>(transitMetaKey('t1', 's1', 's2'))
    expect(stored).toMatchObject({ status: 'ok', at: AT })
    expect(Number.isNaN(Date.parse(stored!.fetchedAt))).toBe(false)
    const url = String((vi.mocked(fetch).mock.calls[0] as unknown[])[0])
    expect(url).toContain('/trips/t1/transit?from_stop=s1&to_stop=s2&at=')
  })

  it('serves the stored copy with fromCache when offline', async () => {
    online(plan)
    await read()
    offline()
    expect(await read()).toMatchObject({ ...plan, at: AT, fromCache: true })
  })

  it('has no copy to serve: surfaces the network error', async () => {
    offline()
    await expect(read()).rejects.toThrow('offline')
  })

  it('replaces the copy with a new fetch', async () => {
    online(plan)
    await read()
    online({ ...plan, duration_s: 900 })
    await read('2026-11-25T10:00:00+01:00')
    const stored = await db.getMeta<{ duration_s: number; at: string }>(transitMetaKey('t1', 's1', 's2'))
    expect(stored).toMatchObject({ duration_s: 900, at: '2026-11-25T10:00:00+01:00' })
  })

  it.each([429, 503])('surfaces a %i without serving the copy', async (code) => {
    online(plan)
    await read()
    status(code)
    await expect(read()).rejects.toMatchObject({ status: code })
    expect(await db.getMeta(transitMetaKey('t1', 's1', 's2'))).toMatchObject({ status: 'ok' })
  })

  it('does not retry a 4xx', () => {
    const retry = transitPlanQuery('t1', 's1', 's2', AT).retry as (n: number, e: unknown) => boolean
    expect(retry(0, new Error('net'))).toBe(true)
    expect(retry(0, new ApiError(404, { code: 'x', message: 'm' }))).toBe(false)
    expect(retry(0, new ApiError(429, { code: 'x', message: 'm' }))).toBe(false)
  })

  it('enqueues nothing in the outbox', async () => {
    online(plan)
    await read()
    await writeTransitTime('t1', 's1', 's2', '10:30')
    expect(await db.outbox.count()).toBe(0)
  })
})

describe('departureFor', () => {
  it('gives the winter offset in Europe/Berlin', () => {
    expect(departureFor('2026-03-28', '09:00', 'Europe/Berlin')).toBe('2026-03-28T09:00:00+01:00')
  })
  it('gives the summer offset after the DST change', () => {
    expect(departureFor('2026-03-29', '09:00', 'Europe/Berlin')).toBe('2026-03-29T09:00:00+02:00')
    expect(departureFor('2026-10-25', '09:00', 'Europe/Berlin')).toBe('2026-10-25T09:00:00+01:00')
  })
  it('handles zones west of UTC and half-hour zones', () => {
    expect(departureFor('2026-07-01', '08:15', 'America/New_York')).toBe('2026-07-01T08:15:00-04:00')
    expect(departureFor('2026-07-01', '08:15', 'Asia/Kolkata')).toBe('2026-07-01T08:15:00+05:30')
  })
  it('falls back to the device zone without or with an unknown zone', () => {
    for (const zone of [null, undefined, 'Nowhere/Land']) {
      const iso = departureFor('2026-07-01', '09:00', zone)!
      expect(iso).toMatch(/^2026-07-01T09:00:00[+-]\d{2}:\d{2}$/)
      expect(new Date(iso).getTime()).toBe(new Date(2026, 6, 1, 9, 0).getTime())
    }
  })
  it('returns null for malformed input', () => {
    expect(departureFor('x', '09:00', 'Europe/Berlin')).toBeNull()
  })
})

describe('picked time', () => {
  it('defaults to 09:00 and persists per leg', async () => {
    expect(await readTransitTime('t1', 's1', 's2')).toBe('09:00')
    await writeTransitTime('t1', 's1', 's2', '14:30')
    expect(await readTransitTime('t1', 's1', 's2')).toBe('14:30')
    expect(await readTransitTime('t1', 's2', 's3')).toBe('09:00')
  })
  it('is removed together with the plans by clearAll', async () => {
    online(plan)
    await read()
    await writeTransitTime('t1', 's1', 's2', '14:30')
    await db.clearAll()
    expect(await db.getMeta(transitMetaKey('t1', 's1', 's2'))).toBeUndefined()
    expect(await db.getMeta(transitTimeMetaKey('t1', 's1', 's2'))).toBeUndefined()
    expect(await readTransitTime('t1', 's1', 's2')).toBe('09:00')
  })
})

describe('useTransitAvailable', () => {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
  )
  it('reads transit_plans and the sources url from the auth config', async () => {
    online({ dev_login: false, transit_plans: true, transit_sources_url: 'https://example.org/src' })
    const { result } = renderHook(() => useTransitAvailable(), { wrapper })
    await waitFor(() => expect(result.current.available).toBe(true))
    expect(result.current.sourcesUrl).toBe('https://example.org/src')
  })
  it('is unavailable when the server does not offer plans', async () => {
    online({ dev_login: false, transit_plans: false, transit_sources_url: '' })
    const { result } = renderHook(() => useTransitAvailable(), { wrapper })
    await new Promise((r) => setTimeout(r, 20))
    expect(result.current.available).toBe(false)
  })
})

describe('purgeTransitMeta', () => {
  const T2 = 't2'
  const putLeg = async (trip: string, from: string, to: string) => {
    await db.setMeta(transitMetaKey(trip, from, to), { ...plan, at: AT, fetchedAt: AT })
    await db.setMeta(transitTimeMetaKey(trip, from, to), '10:00')
  }
  const hasLeg = async (trip: string, from: string, to: string) =>
    (await db.getMeta(transitMetaKey(trip, from, to))) !== undefined &&
    (await db.getMeta(transitTimeMetaKey(trip, from, to))) !== undefined

  it('drops the plan and time keys of a dropped trip and keeps the other trips', async () => {
    await putLeg('t1', 's1', 's2')
    await putLeg(T2, 's5', 's6')
    await purgeTransitMeta(db, new Set(['t1']), new Set())
    expect(await hasLeg('t1', 's1', 's2')).toBe(false)
    expect(await hasLeg(T2, 's5', 's6')).toBe(true)
  })

  it('drops the legs that start or end at a deleted stop and keeps the rest', async () => {
    await putLeg('t1', 's1', 's2')
    await putLeg('t1', 's3', 's1')
    await putLeg('t1', 's3', 's4')
    await db.stops.put({ id: 's1', day_id: 'd1', deleted_at: '2026-11-25T10:00:00Z' } as never)
    await purgeTransitMeta(db, new Set(), new Set())
    expect(await hasLeg('t1', 's1', 's2')).toBe(false)
    expect(await hasLeg('t1', 's3', 's1')).toBe(false)
    expect(await hasLeg('t1', 's3', 's4')).toBe(true)
  })

  it('treats a stop named in the given set as deleted', async () => {
    await putLeg('t1', 's1', 's2')
    await putLeg('t1', 's3', 's4')
    await purgeTransitMeta(db, new Set(), new Set(['s4']))
    expect(await hasLeg('t1', 's3', 's4')).toBe(false)
    expect(await hasLeg('t1', 's1', 's2')).toBe(true)
  })

  it('never drops the device-wide config key', async () => {
    await db.setMeta(transitConfigMetaKey, { transit_plans: true, transit_sources_url: '' })
    await purgeTransitMeta(db, new Set(['t1']), new Set(['s1']))
    expect(await db.getMeta(transitConfigMetaKey)).toBeDefined()
  })
})
