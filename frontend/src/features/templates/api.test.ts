import { QueryClient } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../shared/api/apiFetch'
import { db } from '../../shared/offline/db'
import { USER_KEY } from '../../shared/offline/userKey'
import { wipeLocalData } from '../../shared/offline/wipe'
import {
  createTripFromTemplate,
  deleteTemplate,
  duplicateTrip,
  renameTemplate,
  saveSharedAsTemplate,
  saveTripAsTemplate,
  templateQuery,
  templatesQuery,
  updateTemplate,
  type TripTemplate,
} from './api'

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('../../shared/api/apiFetch', async (orig) => ({ ...(await orig<object>()), apiFetch }))
vi.mock('../../shared/offline/instance', () => ({ syncEngine: { start: vi.fn(), stop: vi.fn(async () => undefined) } }))
vi.mock('../../features/map/offlineTiles', () => ({
  clearOfflineTiles: async () => undefined,
  abortTileDownloads: async () => undefined,
}))

const tpl = (id: string, title = `T ${id}`): TripTemplate => ({
  id,
  title,
  description: null,
  travel_style: 'road_trip',
  day_count: 3,
  stay_names: ['Lisboa'],
  preview_points: [[-9.1, 38.7]],
  created_at: '2026-12-01T10:00:00Z',
  updated_at: '2026-12-01T10:00:00Z',
})

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
const offline = () => apiFetch.mockRejectedValue(new TypeError('offline'))

beforeEach(async () => {
  apiFetch.mockReset()
  await db.clearAll()
  await db.setMeta(USER_KEY, 'u1')
})

afterEach(() => vi.restoreAllMocks())

describe('templates requests', () => {
  it('saveTripAsTemplate POSTs title and description to the trip', async () => {
    apiFetch.mockResolvedValue(tpl('a'))
    await saveTripAsTemplate('t1', { title: 'Portugal', description: 'Coast' })
    expect(apiFetch).toHaveBeenCalledWith('/trips/t1/templates', {
      method: 'POST',
      body: JSON.stringify({ title: 'Portugal', description: 'Coast' }),
    })
  })

  it('saveSharedAsTemplate POSTs to the share token, encoded', async () => {
    apiFetch.mockResolvedValue(tpl('a'))
    await saveSharedAsTemplate('tok/en', { title: 'Shared' })
    expect(apiFetch).toHaveBeenCalledWith('/shared/tok%2Fen/templates', {
      method: 'POST',
      body: JSON.stringify({ title: 'Shared' }),
    })
  })

  it('templateQuery GETs one template', async () => {
    apiFetch.mockResolvedValue(tpl('a'))
    expect(await client().fetchQuery(templateQuery('a'))).toEqual(tpl('a'))
    expect(apiFetch).toHaveBeenCalledWith('/templates/a')
  })

  it('updateTemplate PATCHes, and renameTemplate sends only the title', async () => {
    apiFetch.mockResolvedValue(tpl('a'))
    await updateTemplate('a', { description: null })
    expect(apiFetch).toHaveBeenLastCalledWith('/templates/a', { method: 'PATCH', body: JSON.stringify({ description: null }) })
    await renameTemplate('a', 'New')
    expect(apiFetch).toHaveBeenLastCalledWith('/templates/a', { method: 'PATCH', body: JSON.stringify({ title: 'New' }) })
  })

  it('deleteTemplate sends DELETE', async () => {
    apiFetch.mockResolvedValue(undefined)
    await deleteTemplate('a')
    expect(apiFetch).toHaveBeenCalledWith('/templates/a', { method: 'DELETE' })
  })

  it('createTripFromTemplate POSTs title and start date', async () => {
    apiFetch.mockResolvedValue({ id: 'trip' })
    await createTripFromTemplate('a', { title: 'Go', start_date: '2027-05-01' })
    expect(apiFetch).toHaveBeenCalledWith('/templates/a/trips', {
      method: 'POST',
      body: JSON.stringify({ title: 'Go', start_date: '2027-05-01' }),
    })
  })

  it('duplicateTrip POSTs to the trip, with an empty body by default', async () => {
    apiFetch.mockResolvedValue({ id: 'copy' })
    await duplicateTrip('t1', { title: 'Copy' })
    expect(apiFetch).toHaveBeenLastCalledWith('/trips/t1/duplicate', { method: 'POST', body: JSON.stringify({ title: 'Copy' }) })
    await duplicateTrip('t1')
    expect(apiFetch).toHaveBeenLastCalledWith('/trips/t1/duplicate', { method: 'POST', body: '{}' })
  })
})

describe('templatesQuery offline copy', () => {
  it('GETs the list and keeps it in Dexie meta for the user', async () => {
    apiFetch.mockResolvedValue([tpl('a'), tpl('b')])
    expect(await client().fetchQuery(templatesQuery())).toEqual([tpl('a'), tpl('b')])
    expect(apiFetch).toHaveBeenCalledWith('/templates')
    expect(await db.getMeta('templates:u1')).toEqual([tpl('a'), tpl('b')])
  })

  it('serves the stored list when the request fails without a server answer', async () => {
    apiFetch.mockResolvedValue([tpl('a')])
    await client().fetchQuery(templatesQuery())
    offline()
    expect(await client().fetchQuery(templatesQuery())).toEqual([tpl('a')])
  })

  it('rethrows when offline with nothing stored', async () => {
    offline()
    await expect(client().fetchQuery(templatesQuery())).rejects.toBeTruthy()
  })

  it('rethrows a server error instead of serving the stored list, and drops it on 401', async () => {
    apiFetch.mockResolvedValue([tpl('a')])
    await client().fetchQuery(templatesQuery())
    apiFetch.mockRejectedValue(new ApiError(500, { code: 'internal_error', message: 'x' }))
    await expect(client().fetchQuery(templatesQuery())).rejects.toMatchObject({ status: 500 })
    expect(await db.getMeta('templates:u1')).toBeDefined()
    apiFetch.mockRejectedValue(new ApiError(401, { code: 'unauthorized', message: 'x' }))
    await expect(client().fetchQuery(templatesQuery())).rejects.toMatchObject({ status: 401 })
    expect(await db.getMeta('templates:u1')).toBeUndefined()
  })

  it('still returns the fresh list when storing it fails', async () => {
    apiFetch.mockResolvedValue([tpl('a')])
    vi.spyOn(db, 'setMeta').mockRejectedValue(new Error('quota'))
    expect(await client().fetchQuery(templatesQuery())).toEqual([tpl('a')])
  })

  it("keeps the copy per user: another user offline does not get it", async () => {
    apiFetch.mockResolvedValue([tpl('a')])
    await client().fetchQuery(templatesQuery())
    await db.setMeta(USER_KEY, 'u2')
    offline()
    await expect(client().fetchQuery(templatesQuery())).rejects.toBeTruthy()
  })

  it('deleteTemplate and updateTemplate update the stored list', async () => {
    apiFetch.mockResolvedValue([tpl('a'), tpl('b')])
    await client().fetchQuery(templatesQuery())
    apiFetch.mockResolvedValue({ ...tpl('a'), title: 'Renamed' })
    await renameTemplate('a', 'Renamed')
    expect(((await db.getMeta('templates:u1')) as TripTemplate[]).map((t) => t.title)).toEqual(['Renamed', 'T b'])
    apiFetch.mockResolvedValue(undefined)
    await deleteTemplate('a')
    expect(((await db.getMeta('templates:u1')) as TripTemplate[]).map((t) => t.id)).toEqual(['b'])
  })

  it('a newly saved template is added to the front of the stored list', async () => {
    apiFetch.mockResolvedValue([tpl('a')])
    await client().fetchQuery(templatesQuery())
    apiFetch.mockResolvedValue(tpl('n'))
    await saveTripAsTemplate('t1', { title: 'N' })
    expect(((await db.getMeta('templates:u1')) as TripTemplate[]).map((t) => t.id)).toEqual(['n', 'a'])
  })

  it('is removed by the logout wipe', async () => {
    apiFetch.mockResolvedValue([tpl('a')])
    await client().fetchQuery(templatesQuery())
    await wipeLocalData()
    expect(await db.getMeta('templates:u1')).toBeUndefined()
  })
})
