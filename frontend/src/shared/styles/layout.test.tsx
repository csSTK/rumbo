import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DESKTOP_QUERY, STACKED_HEADER_QUERY, useDesktopLayout, useStackedHeader } from './layout'

function stubMatchMedia(matches: boolean) {
  let listener: () => void = () => {}
  const state = { matches }
  vi.stubGlobal('matchMedia', (q: string) => ({
    get matches() {
      return q === DESKTOP_QUERY && state.matches
    },
    addEventListener: (_: string, l: () => void) => (listener = l),
    removeEventListener: () => {},
  }))
  return (value: boolean) => {
    state.matches = value
    act(() => listener())
  }
}

afterEach(() => vi.unstubAllGlobals())

describe('useDesktopLayout', () => {
  it('is false without matchMedia', () => {
    expect(renderHook(() => useDesktopLayout()).result.current).toBe(false)
  })

  it('follows the desktop media query', () => {
    const set = stubMatchMedia(true)
    const { result } = renderHook(() => useDesktopLayout())
    expect(result.current).toBe(true)
    set(false)
    expect(result.current).toBe(false)
  })

  it('removes the same change listener on unmount', () => {
    const add = vi.fn()
    const remove = vi.fn()
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: add,
      removeEventListener: remove,
    }))
    const { unmount } = renderHook(() => useDesktopLayout())
    expect(add).toHaveBeenCalledWith('change', expect.any(Function))
    const handler = add.mock.calls[0][1]
    expect(remove).not.toHaveBeenCalled()
    unmount()
    expect(remove).toHaveBeenCalledWith('change', handler)
  })

  it('uses a 1024px breakpoint', () => {
    expect(DESKTOP_QUERY).toBe('(min-width: 1024px)')
  })
})

describe('useStackedHeader', () => {
  it('follows the stacked-header query in rem, so it tracks the browser text size', () => {
    let listener: () => void = () => {}
    const state = { matches: true }
    vi.stubGlobal('matchMedia', (q: string) => ({
      get matches() {
        return q === STACKED_HEADER_QUERY && state.matches
      },
      addEventListener: (_: string, l: () => void) => (listener = l),
      removeEventListener: () => {},
    }))
    const { result } = renderHook(() => useStackedHeader())
    expect(result.current).toBe(true)
    state.matches = false
    act(() => listener())
    expect(result.current).toBe(false)
    expect(STACKED_HEADER_QUERY).toBe('(max-width: 21.5rem)')
  })
})
