import { beforeEach, describe, expect, it, vi } from 'vitest'

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('../../shared/api/apiFetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../shared/api/apiFetch')>()),
  apiFetch,
}))

import { ApiError } from '../../shared/api/apiFetch'
import { importCommit, importPreview } from './api'

beforeEach(() => {
  apiFetch.mockReset()
})

describe('importPreview', () => {
  it('posts the file as multipart form data to the preview endpoint', async () => {
    apiFetch.mockResolvedValue([])
    const file = new File(['Title,Note\nCafe,x'], 'Saved.csv', { type: 'text/csv' })
    await importPreview('t1', file)
    const [path, init] = apiFetch.mock.calls[0]
    expect(path).toBe('/trips/t1/wishlist/import/preview')
    expect(init.method).toBe('POST')
    expect(init.body).toBeInstanceOf(FormData)
    expect((init.body as FormData).get('file')).toBe(file)
    expect(init.headers).toBeUndefined()
  })

  it('returns the preview as the server sent it', async () => {
    const preview = { rows: [{ index: 0, name: 'Cafe', note: null, status: 'matched', candidate: null }], place_quota_remaining: 7 }
    apiFetch.mockResolvedValue(preview)
    expect(await importPreview('t1', new File(['x'], 'a.csv'))).toBe(preview)
  })

  it.each([
    ['wishlist_import_unsupported_format', 400],
    ['wishlist_import_malformed', 400],
    ['wishlist_import_empty', 400],
    ['wishlist_import_too_many_rows', 400],
    ['wishlist_import_too_large', 413],
    ['rate_limited', 429],
  ])('surfaces the %s error code', async (code, status) => {
    apiFetch.mockImplementation(() => Promise.reject(new ApiError(status, { code, message: 'm' })))
    const error = await importPreview('t1', new File(['x'], 'a.csv')).catch((e: unknown) => e)
    expect(error).toHaveProperty('code', code)
    expect(error).toHaveProperty('status', status)
  })
})

describe('importCommit', () => {
  it('posts the items as JSON, by place id or by name and coordinates', async () => {
    apiFetch.mockResolvedValue([])
    const items = [{ place_id: 'p1', note: 'n' }, { name: 'Bar', latitude: 1, longitude: 2 }]
    await importCommit('t1', items)
    const [path, init] = apiFetch.mock.calls[0]
    expect(path).toBe('/trips/t1/wishlist/import')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toEqual({ items })
  })

  it('surfaces the place quota error', async () => {
    apiFetch.mockImplementation(() => Promise.reject(new ApiError(429, { code: 'place_quota', message: 'm' })))
    const error = await importCommit('t1', [{ place_id: 'p1' }]).catch((e: unknown) => e)
    expect(error).toHaveProperty('code', 'place_quota')
  })
})
