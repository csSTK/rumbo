import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchAttachment, formatPrice, parsePrice, priceInputValue } from './api'
import { toMinor } from '../../shared/money'
import { onUnauthorized } from '../../shared/api/unauthorized'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('fetchAttachment (ticket file)', () => {
  it('returns the attachment as a blob from the booking attachment path', async () => {
    const fn = vi.fn().mockResolvedValue(new Response(new Uint8Array([37, 80, 68, 70]), { headers: { 'Content-Type': 'application/pdf' } }))
    vi.stubGlobal('fetch', fn)

    const blob = await fetchAttachment('t1', 'b1')

    expect(blob.size).toBe(4)
    expect(blob.type).toBe('application/pdf')
    expect(fn.mock.calls[0][0]).toBe('/api/trips/t1/bookings/b1/attachment')
    expect((fn.mock.calls[0][1] as RequestInit).credentials).toBe('include')
  })

  it('reports a 401 to the unauthorized handler with the bookings path', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ code: 'unauthorized', message: 'Sign in' }, { status: 401 })),
    )
    const handler = vi.fn()
    const unregister = onUnauthorized(handler)
    try {
      await expect(fetchAttachment('t1', 'b1')).rejects.toMatchObject({ name: 'ApiError', status: 401 })
      expect(handler).toHaveBeenCalledTimes(1)
      expect(handler).toHaveBeenCalledWith('/bookings')
    } finally {
      unregister()
    }
  })
})

describe('price helpers use the shared exponent table', () => {
  const codes = ['EUR', 'JPY', 'VND', 'CLP', 'XOF', 'KWD', 'IQD', 'RSD', 'ALL', 'LAK', 'MMK', 'CLF']

  it('shows a 5,000 RSD amount saved through toMinor as 5,000', () => {
    const text = formatPrice(toMinor(5000, 'RSD'), 'RSD')
    expect(text).toContain('5,000')
    expect(text).not.toContain('500,000')
  })

  it.each(codes)('round-trips %s through toMinor, formatPrice-scale, parsePrice and priceInputValue', (code) => {
    const minor = toMinor(1234, code)
    expect(parsePrice(priceInputValue(minor, code), code)).toBe(minor)
    expect(parsePrice('1234', code)).toBe(minor)
    expect(formatPrice(minor, code).replace(/\D/g, '')).toMatch(/^1234/)
  })

  it('formats 1,500,000 VND without scaling', () => {
    expect(priceInputValue(1_500_000, 'VND')).toBe('1500000')
    expect(parsePrice('1.250', 'KWD')).toBe(1250)
  })
})
