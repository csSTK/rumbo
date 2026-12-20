import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, apiFetch, apiFetchBytes } from './apiFetch'
import { onUnauthorized } from './unauthorized'

function mockFetch(response: Response) {
  const fn = vi.fn().mockResolvedValue(response)
  vi.stubGlobal('fetch', fn)
  return fn
}

afterEach(() => {
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})

describe('apiFetch referrer on the public share page', () => {
  it('sends no referrer from /shared/<token>, whatever route the shell was loaded on', async () => {
    window.history.replaceState(null, '', '/shared/tok')
    const fn = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(Response.json({})))
    vi.stubGlobal('fetch', fn)
    await apiFetch('/auth/me')
    await apiFetchBytes('/x')
    expect(fn.mock.calls[0]![1]?.referrerPolicy).toBe('no-referrer')
    expect(fn.mock.calls[1]![1]?.referrerPolicy).toBe('no-referrer')
  })

  it('sends no referrer from /join/<token> too', async () => {
    window.history.replaceState(null, '', '/join/tok')
    const fn = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(Response.json({})))
    vi.stubGlobal('fetch', fn)
    await apiFetch('/join/tok')
    await apiFetchBytes('/x')
    expect(fn.mock.calls[0]![1]?.referrerPolicy).toBe('no-referrer')
    expect(fn.mock.calls[1]![1]?.referrerPolicy).toBe('no-referrer')
  })

  it.each(['/Shared/tok', '/JOIN/tok', '//shared/tok', '///JOIN/tok'])('sends no referrer from %s (the router matches case-insensitively)', async (path) => {
    window.history.replaceState(null, '', `${window.location.origin}${path}`)
    const fn = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(Response.json({})))
    vi.stubGlobal('fetch', fn)
    await apiFetch('/auth/me')
    await apiFetchBytes('/x')
    expect(fn.mock.calls[0]![1]?.referrerPolicy).toBe('no-referrer')
    expect(fn.mock.calls[1]![1]?.referrerPolicy).toBe('no-referrer')
  })

  it('leaves the page default on other routes', async () => {
    window.history.replaceState(null, '', '/trips/1')
    const fn = mockFetch(Response.json({}))
    await apiFetch('/auth/me')
    expect(fn.mock.calls[0]![1]?.referrerPolicy).toBeUndefined()
  })
})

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

  it('carries the parsed body on ApiError, including shapes other than {code, message}', async () => {
    const results = { results: [{ table: 'trips', id: '1', status: 'conflict' }] }
    mockFetch(Response.json(results, { status: 409 }))
    const error = await apiFetch('/sync', { method: 'POST' }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).body).toEqual(results)
  })

  it('sets the ApiError body to null when the error body is not JSON', async () => {
    mockFetch(new Response('boom', { status: 500 }))
    const error = await apiFetch('/x').catch((e: unknown) => e)
    expect((error as ApiError).body).toBeNull()
  })

  it('falls back to a generic error when the body is not JSON', async () => {
    mockFetch(new Response('boom', { status: 500 }))
    await expect(apiFetch('/x')).rejects.toMatchObject({ status: 500, code: 'unknown_error' })
  })

  it('returns undefined for 204 responses', async () => {
    mockFetch(new Response(null, { status: 204 }))
    await expect(apiFetch('/x', { method: 'DELETE' })).resolves.toBeUndefined()
  })

  it('leaves the Content-Type of a FormData body to the browser (multipart boundary)', async () => {
    const fn = mockFetch(Response.json({}))
    const form = new FormData()
    form.append('title', 'Passport')
    await apiFetch('/documents', { method: 'POST', body: form })
    const headers = new Headers((fn.mock.calls[0][1] as RequestInit).headers)
    expect(headers.has('Content-Type')).toBe(false)
  })
})

describe('apiFetch uploads', () => {
  it('leaves the Content-Type of a FormData body to the browser', async () => {
    const fn = mockFetch(Response.json({ ok: true }))
    const body = new FormData()
    body.append('file', new Blob(['x'], { type: 'image/png' }), 'qr.png')
    await apiFetch('/upload', { method: 'POST', body })
    const headers = fn.mock.calls[0][1].headers as Headers
    expect(headers.has('Content-Type')).toBe(false)
  })
})

describe('apiFetch health', () => {
  it('surfaces a degraded /health 503 as ApiError code degraded', async () => {
    mockFetch(Response.json({ status: 'degraded', database: 'unavailable' }, { status: 503 }))
    const error = await apiFetch('/health').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ status: 503, code: 'degraded' })
    expect((error as ApiError).message).toContain('unavailable')
  })

  it('keeps unknown_error for other 503 bodies', async () => {
    mockFetch(Response.json({ foo: 1 }, { status: 503 }))
    await expect(apiFetch('/health')).rejects.toMatchObject({ code: 'unknown_error' })
  })
})

describe('apiFetch CSRF', () => {
  afterEach(() => {
    document.cookie = 'rumbo_csrf=; max-age=0'
  })

  const sentHeaders = (fn: ReturnType<typeof mockFetch>) =>
    new Headers((fn.mock.calls[0][1] as RequestInit).headers)

  it('sends X-CSRF-Token from the rumbo_csrf cookie on non-GET requests', async () => {
    document.cookie = 'rumbo_csrf=tok%20en1'
    const fn = mockFetch(new Response(null, { status: 204 }))
    await apiFetch('/auth/logout', { method: 'POST' })
    expect(sentHeaders(fn).get('X-CSRF-Token')).toBe('tok en1')
  })

  it('sends X-CSRF-Token from the __Host- prefixed cookie', async () => {
    const spy = vi.spyOn(document, 'cookie', 'get').mockReturnValue('__Host-rumbo_csrf=host-tok')
    const fn = mockFetch(new Response(null, { status: 204 }))
    await apiFetch('/auth/logout', { method: 'POST' })
    expect(sentHeaders(fn).get('X-CSRF-Token')).toBe('host-tok')
    spy.mockRestore()
  })

  it('does not send the CSRF header on GET requests', async () => {
    document.cookie = 'rumbo_csrf=abc'
    const fn = mockFetch(Response.json({}))
    await apiFetch('/auth/me')
    expect(sentHeaders(fn).has('X-CSRF-Token')).toBe(false)
  })

  it('sends no CSRF header when the cookie is absent', async () => {
    const fn = mockFetch(new Response(null, { status: 204 }))
    await apiFetch('/auth/link', { method: 'POST', body: '{}' })
    expect(sentHeaders(fn).has('X-CSRF-Token')).toBe(false)
  })
})

describe('apiFetchBytes', () => {
  it('returns the response bytes as an ArrayBuffer from /api', async () => {
    const fn = mockFetch(new Response(new Uint8Array([37, 80, 68, 70])))
    const bytes = await apiFetchBytes('/documents/d1/file')
    expect(bytes).toBeInstanceOf(ArrayBuffer)
    expect(Array.from(new Uint8Array(bytes))).toEqual([37, 80, 68, 70])
    expect(fn.mock.calls[0][0]).toBe('/api/documents/d1/file')
    expect((fn.mock.calls[0][1] as RequestInit).credentials).toBe('include')
  })

  it('throws ApiError with the typed error shape on a JSON error response', async () => {
    mockFetch(Response.json({ code: 'not_found', message: 'No such document' }, { status: 404 }))
    const error = await apiFetchBytes('/documents/d1/file').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ status: 404, code: 'not_found', message: 'No such document' })
  })

  it('falls back to a generic error when the error body is not JSON', async () => {
    mockFetch(new Response('boom', { status: 500 }))
    await expect(apiFetchBytes('/documents/d1/file')).rejects.toMatchObject({
      status: 500,
      code: 'unknown_error',
    })
  })

  it('reports a 401 to the unauthorized handler and still throws ApiError', async () => {
    mockFetch(Response.json({ code: 'unauthorized', message: 'Sign in' }, { status: 401 }))
    const handler = vi.fn()
    const unregister = onUnauthorized(handler)
    try {
      await expect(apiFetchBytes('/documents/d1/file')).rejects.toMatchObject({ status: 401 })
      expect(handler).toHaveBeenCalledWith('/documents/d1/file')
    } finally {
      unregister()
    }
  })

  it('sends X-CSRF-Token on non-GET requests', async () => {
    document.cookie = 'rumbo_csrf=csrf-bytes'
    const fn = mockFetch(new Response(new Uint8Array([1])))
    await apiFetchBytes('/documents/d1/file', { method: 'POST' })
    expect(new Headers((fn.mock.calls[0][1] as RequestInit).headers).get('X-CSRF-Token')).toBe('csrf-bytes')
    document.cookie = 'rumbo_csrf=; max-age=0'
  })
})
