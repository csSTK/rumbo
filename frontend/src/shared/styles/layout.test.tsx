import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DESKTOP_QUERY, useDesktopLayout } from './layout'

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

  it('uses a 1024px breakpoint', () => {
    expect(DESKTOP_QUERY).toBe('(min-width: 1024px)')
  })
})
