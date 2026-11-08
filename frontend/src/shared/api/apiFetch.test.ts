import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, apiFetch } from './apiFetch'

function mockFetch(response: Response) {
  const fn = vi.fn().mockResolvedValue(response)
  vi.stubGlobal('fetch', fn)
  return fn
}

afterEach(() => vi.unstubAllGlobals())

describe('apiFetch', () => {
  it('returns parsed JSON from /api on success', async () => {
    const fn = mockFetch(Response.json({ ok: true }))
    await expect(apiFetch<{ ok: boolean }>('/health')).resolves.toEqual({ ok: true })
    expect(fn.mock.calls[0][0]).toBe('/api/health')
  })

  it('throws ApiError with the typed error shape on a JSON error response', async () => {
    mockFetch(Response.json({ code: 'not_found', message: 'No such trip' }, { status: 404 }))
    const error = await apiFetch('/trips/1').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ status: 404, code: 'not_found', message: 'No such trip' })
  })

  it('falls back to a generic error when the body is not JSON', async () => {
    mockFetch(new Response('boom', { status: 500 }))
    await expect(apiFetch('/x')).rejects.toMatchObject({ status: 500, code: 'unknown_error' })
  })

  it('returns undefined for 204 responses', async () => {
    mockFetch(new Response(null, { status: 204 }))
    await expect(apiFetch('/x', { method: 'DELETE' })).resolves.toBeUndefined()
  })
})
