import { onlineManager, QueryClient, QueryObserver } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../shared/api/apiFetch'
import { queryClient } from '../../shared/api/queryClient'
import { db } from '../../shared/offline/db'
import { type IndoorIdeas, indoorIdeasQuery, indoorMetaKey } from './api'

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('../../shared/api/apiFetch', async (orig) => ({
  ...(await orig<typeof import('../../shared/api/apiFetch')>()),
  apiFetch,
}))

const IDEAS: IndoorIdeas = {
  anchor: { name: 'Hotel Sol', longitude: -9.14, latitude: 38.72 },
  radius_m: 5000,
  ideas: [
    {
      place: { id: 'p1', name: 'Oceanario', longitude: -9.09, latitude: 38.76, address: null, country_code: 'PT', timezone: 'Europe/Lisbon', category: 'aquarium', bbox: null },
      category: 'aquarium',
      distance_m: 4200,
      open_today: 'open',
      opening_hours: 'Mo-Su 10:00-20:00',
    },
  ],
}

const setOnline = (value: boolean) => vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(value)
const run = (tripId = 't1', dayId = 'd1') =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } }).fetchQuery(indoorIdeasQuery(tripId, dayId))

beforeEach(async () => {
  apiFetch.mockReset()
  setOnline(true)
  await db.meta.clear()
})
afterEach(() => vi.restoreAllMocks())

describe('indoorIdeasQuery', () => {
  it('fetches once online, stores the copy per trip and day and returns live data without asOf', async () => {
    apiFetch.mockResolvedValue(IDEAS)
    const result = await run()
    expect(apiFetch).toHaveBeenCalledTimes(1)
    expect(apiFetch).toHaveBeenCalledWith('/trips/t1/days/d1/indoor-ideas')
    expect(result).toEqual({ ideas: IDEAS, asOf: null })
    const stored = await db.getMeta<{ ideas: IndoorIdeas; fetchedAt: string }>(indoorMetaKey('t1', 'd1'))
    expect(indoorMetaKey('t1', 'd1')).toBe('indoor:t1:d1')
    expect(stored?.ideas).toEqual(IDEAS)
    expect(typeof stored?.fetchedAt).toBe('string')
  })

  it('makes no request offline and returns the stored copy with asOf', async () => {
    apiFetch.mockResolvedValueOnce(IDEAS)
    await run()
    const stored = await db.getMeta<{ fetchedAt: string }>(indoorMetaKey('t1', 'd1'))
    apiFetch.mockClear()
    setOnline(false)
    expect(await run()).toEqual({ ideas: IDEAS, asOf: stored?.fetchedAt })
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it('returns null offline when nothing is stored', async () => {
    setOnline(false)
    expect(await run()).toBeNull()
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it('serves the stored copy when the request fails without a server answer', async () => {
    apiFetch.mockResolvedValueOnce(IDEAS)
    await run()
    const stored = await db.getMeta<{ fetchedAt: string }>(indoorMetaKey('t1', 'd1'))
    apiFetch.mockRejectedValue(new TypeError('Failed to fetch'))
    expect(await run()).toEqual({ ideas: IDEAS, asOf: stored?.fetchedAt })
  })

  it('throws when the request fails without an answer and nothing is stored', async () => {
    apiFetch.mockRejectedValue(new TypeError('Failed to fetch'))
    await expect(run()).rejects.toThrow('Failed to fetch')
  })

  it.each([401, 403, 404])('drops the stored copy on %s and throws', async (status) => {
    apiFetch.mockResolvedValueOnce(IDEAS)
    await run()
    apiFetch.mockRejectedValue(new ApiError(status, { code: 'x', message: 'no' }))
    await expect(run()).rejects.toBeInstanceOf(ApiError)
    expect(await db.getMeta(indoorMetaKey('t1', 'd1'))).toBeUndefined()
  })

  it.each([429, 502])('keeps the stored copy on %s and throws', async (status) => {
    apiFetch.mockResolvedValueOnce(IDEAS)
    await run()
    apiFetch.mockRejectedValue(new ApiError(status, { code: 'x', message: 'no' }))
    await expect(run()).rejects.toBeInstanceOf(ApiError)
    expect(await db.getMeta(indoorMetaKey('t1', 'd1'))).toBeDefined()
  })

  it("never returns another day's copy", async () => {
    apiFetch.mockResolvedValueOnce(IDEAS)
    await run('t1', 'dA')
    setOnline(false)
    expect(await run('t1', 'dB')).toBeNull()
    expect(await run('t2', 'dA')).toBeNull()
  })

  it('makes a single request when the server answers 429 under the app retry policy', async () => {
    apiFetch.mockRejectedValue(new ApiError(429, { code: 'rate_limited', message: 'slow' }))
    const retry = queryClient.getDefaultOptions().queries?.retry
    const client = new QueryClient({ defaultOptions: { queries: { retry, retryDelay: 1 } } })
    await expect(client.fetchQuery(indoorIdeasQuery('t1', 'd1'))).rejects.toThrow()
    expect(apiFetch).toHaveBeenCalledTimes(1)
  })

  it('refetches a device copy as soon as the device reconnects and then returns live data', async () => {
    apiFetch.mockResolvedValueOnce(IDEAS)
    await run()
    apiFetch.mockClear()
    setOnline(false)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    onlineManager.setOnline(false)
    client.mount()
    const observer = new QueryObserver(client, indoorIdeasQuery('t1', 'd1', true))
    const unsubscribe = observer.subscribe(() => undefined)
    await vi.waitFor(() => expect(observer.getCurrentResult().data?.asOf).toEqual(expect.any(String)))
    expect(apiFetch).not.toHaveBeenCalled()
    setOnline(true)
    apiFetch.mockResolvedValue(IDEAS)
    onlineManager.setOnline(true)
    await vi.waitFor(() => expect(observer.getCurrentResult().data?.asOf).toBeNull())
    expect(apiFetch).toHaveBeenCalledTimes(1)
    unsubscribe()
    client.unmount()
  })

  it('is disabled until the caller says the day is rainy', () => {
    expect(indoorIdeasQuery('t1', 'd1').enabled).toBe(false)
    expect(indoorIdeasQuery('t1', 'd1', true).enabled).toBe(true)
  })
})
