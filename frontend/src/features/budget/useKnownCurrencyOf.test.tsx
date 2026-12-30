import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Trip } from '../trips/api'
import { useKnownCurrencyOf } from './hooks'

afterEach(() => vi.unstubAllGlobals())

function wrap() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

describe('useKnownCurrencyOf', () => {
  it('is undefined without a trip', () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => undefined)))
    const { result } = renderHook(() => useKnownCurrencyOf(undefined), { wrapper: wrap() })
    expect(result.current).toBeUndefined()
  })

  it('is the trip currency at once, before /auth/me answers', () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => undefined)))
    const { result } = renderHook(() => useKnownCurrencyOf({ currency: 'USD' } as Trip), { wrapper: wrap() })
    expect(result.current).toBe('USD')
  })

  it('waits for the home currency when the trip row has none, never showing EUR first', async () => {
    let answer: (r: Response) => void = () => undefined
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))))
    const { result } = renderHook(() => useKnownCurrencyOf({} as Trip), { wrapper: wrap() })
    expect(result.current).toBeUndefined()
    answer(Response.json({ id: 'u1', email: 'a@b.c', display_name: null, home_currency: 'CHF' }))
    await waitFor(() => expect(result.current).toBe('CHF'))
  })

  it('falls back to EUR once /auth/me failed', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('offline'))))
    const { result } = renderHook(() => useKnownCurrencyOf({} as Trip), { wrapper: wrap() })
    await waitFor(() => expect(result.current).toBe('EUR'))
  })
})
