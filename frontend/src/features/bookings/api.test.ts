import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchAttachment, parsePrice, priceInputValue } from './api'
import { i18n } from '../../shared/i18n'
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

describe('parsePrice by UI language', () => {
  afterEach(async () => {
    await i18n.changeLanguage('en')
  })

  it('reads 1,500 as thousands in English and 1.250 as thousands in German', async () => {
    expect(parsePrice('1,500', 'EUR')).toBe(150000)
    await i18n.changeLanguage('de')
    expect(parsePrice('1.250', 'EUR')).toBe(125000)
    expect(parsePrice('12,50', 'EUR')).toBe(1250)
    expect(parsePrice('12.50', 'EUR')).toBe(1250)
  })

  it('accepts both separators and refuses extra decimals', () => {
    expect(parsePrice('1,500.00', 'EUR')).toBe(150000)
    expect(parsePrice('1.234', 'EUR')).toBeNull()
    expect(parsePrice('5.5', 'JPY')).toBeNull()
    expect(parsePrice('1,500', 'JPY')).toBe(1500)
  })

  it('round-trips a prefilled edit value in every language', async () => {
    for (const lang of ['en', 'de', 'es', 'fr'] as const) {
      await i18n.changeLanguage(lang)
      for (const [minor, cur] of [[1234, 'KWD'], [150000, 'EUR'], [5000, 'JPY'], [123456, 'EUR']] as const) {
        expect(parsePrice(priceInputValue(minor, cur), cur)).toBe(minor)
      }
    }
  })
})
