import { QueryClient } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { queryClient } from '../../shared/api/queryClient'
import { poiAlongQuery, poiNearbyQuery } from './api'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** A client with the app's retry policy, so the test sees what a POI query really does. */
function appPolicyClient() {
  const retry = queryClient.getDefaultOptions().queries?.retry
  return new QueryClient({ defaultOptions: { queries: { retry, retryDelay: 1 } } })
}

function stubStatus(status: number) {
  const urls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      urls.push(url)
      return Promise.resolve(Response.json({ code: 'x', message: 'x' }, { status }))
    }),
  )
  return urls
}

describe('POI queries and the retry policy', () => {
  it('makes a single request for nearby search when the server answers 429', async () => {
    const urls = stubStatus(429)
    await expect(appPolicyClient().fetchQuery(poiNearbyQuery([8.5, 47.3], ['campsite']))).rejects.toThrow()
    expect(urls).toHaveLength(1)
  })

  it('makes a single request for a leg search when the server answers 429', async () => {
    const urls = stubStatus(429)
    await expect(appPolicyClient().fetchQuery(poiAlongQuery('trip-1', 'leg-1', ['fuel']))).rejects.toThrow()
    expect(urls).toHaveLength(1)
  })

  it('makes a single request when the server answers another 4xx', async () => {
    const urls = stubStatus(404)
    await expect(appPolicyClient().fetchQuery(poiNearbyQuery([8.5, 47.3], ['fuel']))).rejects.toThrow()
    expect(urls).toHaveLength(1)
  })

  it('retries a 5xx answer a limited number of times', async () => {
    const urls = stubStatus(502)
    await expect(appPolicyClient().fetchQuery(poiNearbyQuery([8.5, 47.3], ['charging']))).rejects.toThrow()
    expect(urls.length).toBeGreaterThan(1)
    expect(urls.length).toBeLessThanOrEqual(4)
  })
})
