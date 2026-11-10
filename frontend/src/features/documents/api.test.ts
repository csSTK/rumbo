import { afterEach, describe, expect, it, vi } from 'vitest'
import { uploadDocument } from './api'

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
    const sent = new Request('http://localhost/api/documents', init)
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
