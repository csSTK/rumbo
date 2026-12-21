import { Blob as NodeBlob } from 'node:buffer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchDocumentFile, uploadDocument } from './api'
import { onUnauthorized } from '../../shared/api/unauthorized'

afterEach(() => {
  vi.unstubAllGlobals()
  document.cookie = 'rumbo_csrf=; max-age=0'
})

describe('uploadDocument', () => {
  it('sends a multipart body with a boundary, the CSRF header and the form fields', async () => {
    document.cookie = 'rumbo_csrf=csrf-token-1'
    const fn = vi.fn().mockResolvedValue(Response.json({ id: 'd1', title: 'Passport' }))
    vi.stubGlobal('fetch', fn)
    const file = new File(['%PDF'], 'passport.pdf', { type: 'application/pdf' })

    await uploadDocument({ file, title: 'Passport', kind: 'passport', expires_on: '2030-01-01' })

    const [url, init] = fn.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/documents')
    expect(init.method).toBe('POST')
    expect(init.credentials).toBe('include')

    const headers = new Headers(init.headers)
    expect(headers.get('X-CSRF-Token')).toBe('csrf-token-1')
    expect(headers.has('Content-Type')).toBe(false)

    const form = init.body as FormData
    expect(form).toBeInstanceOf(FormData)
    expect(form.get('title')).toBe('Passport')
    expect(form.get('kind')).toBe('passport')
    expect(form.get('expires_on')).toBe('2030-01-01')
    expect((form.get('file') as File).name).toBe('passport.pdf')

    // The browser derives the multipart boundary from the body; a Request built from the same
    // body shows the header that would be sent.
    // Vitest's jsdom bridge cannot read the bytes of a jsdom File (it looks up jsdom internals that
    // moved in jsdom 31.2), so the same fields go into the body with the file as a Node Blob.
    const urlEncoded = { headers: { 'content-type': 'application/x-www-form-urlencoded' } }
    const NodeFormData = (await new Response('a=b', urlEncoded).formData()).constructor as typeof FormData
    const nodeForm = new NodeFormData()
    form.forEach((value, key) => {
      if (typeof value === 'string') nodeForm.append(key, value)
      else nodeForm.append(key, new NodeBlob([value.name]) as unknown as Blob, value.name)
    })
    const sent = new Request('http://localhost/api/documents', { ...init, body: nodeForm })
    expect(sent.headers.get('content-type')).toMatch(/^multipart\/form-data; boundary=\S+$/)
  })

  it('omits expires_on when no expiry date is given', async () => {
    const fn = vi.fn().mockResolvedValue(Response.json({ id: 'd2' }))
    vi.stubGlobal('fetch', fn)
    const file = new File(['x'], 'visa.pdf', { type: 'application/pdf' })

    await uploadDocument({ file, title: 'Visa', kind: 'visa' })

    const form = (fn.mock.calls[0][1] as RequestInit).body as FormData
    expect(form.has('expires_on')).toBe(false)
  })

  it('throws ApiError with the typed error shape on a failed upload', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ code: 'file_too_large', message: 'File is too large' }, { status: 413 })),
    )
    const file = new File(['x'], 'big.pdf', { type: 'application/pdf' })

    await expect(uploadDocument({ file, title: 'Big', kind: 'other' })).rejects.toMatchObject({
      status: 413,
      code: 'file_too_large',
      message: 'File is too large',
    })
  })
})

describe('uploadDocument unauthorized', () => {
  it('reports a 401 to the unauthorized handler with the documents path', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ code: 'unauthorized', message: 'Sign in' }, { status: 401 })),
    )
    const handler = vi.fn()
    const unregister = onUnauthorized(handler)
    try {
      const file = new File(['x'], 'visa.pdf', { type: 'application/pdf' })
      await expect(uploadDocument({ file, title: 'Visa', kind: 'visa' })).rejects.toMatchObject({ status: 401 })
      expect(handler).toHaveBeenCalledWith('/documents')
    } finally {
      unregister()
    }
  })
})

describe('fetchDocumentFile', () => {
  it('returns the decrypted bytes from /api/documents/:id/file', async () => {
    const fn = vi.fn().mockResolvedValue(new Response(new Uint8Array([37, 80, 68, 70])))
    vi.stubGlobal('fetch', fn)

    const bytes = await fetchDocumentFile('d1')

    expect(bytes).toBeInstanceOf(ArrayBuffer)
    expect(Array.from(new Uint8Array(bytes))).toEqual([37, 80, 68, 70])
    expect(fn.mock.calls[0][0]).toBe('/api/documents/d1/file')
    expect((fn.mock.calls[0][1] as RequestInit).credentials).toBe('include')
  })

  it('throws ApiError with the typed error shape on a failed download', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ code: 'not_found', message: 'No such document' }, { status: 404 })),
    )

    await expect(fetchDocumentFile('d1')).rejects.toMatchObject({
      name: 'ApiError',
      status: 404,
      code: 'not_found',
      message: 'No such document',
    })
  })

  it('reports a 401 to the unauthorized handler', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ code: 'unauthorized', message: 'Sign in' }, { status: 401 })),
    )
    const handler = vi.fn()
    const unregister = onUnauthorized(handler)
    try {
      await expect(fetchDocumentFile('d1')).rejects.toMatchObject({ status: 401 })
      expect(handler).toHaveBeenCalledWith('/documents/d1/file')
    } finally {
      unregister()
    }
  })
})
