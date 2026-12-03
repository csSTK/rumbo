import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readHeaderCollapsed, useHeaderCollapsed, writeHeaderCollapsed } from './headerCollapse'

const KEY = 'rumbo:trip-header-collapsed'

afterEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('headerCollapse', () => {
  it('reads as expanded when nothing is stored', () => {
    expect(readHeaderCollapsed()).toBe(false)
  })

  it('stores and reads the collapsed state', () => {
    writeHeaderCollapsed(true)
    expect(localStorage.getItem(KEY)).toBe('1')
    expect(readHeaderCollapsed()).toBe(true)
    writeHeaderCollapsed(false)
    expect(localStorage.getItem(KEY)).toBeNull()
    expect(readHeaderCollapsed()).toBe(false)
  })

  it('reads an invalid stored value as expanded', () => {
    localStorage.setItem(KEY, 'yes')
    expect(readHeaderCollapsed()).toBe(false)
  })

  it('reads as expanded and does not throw when storage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied') })
    expect(readHeaderCollapsed()).toBe(false)
    expect(() => writeHeaderCollapsed(true)).not.toThrow()
  })

  it('the hook updates its state and persists it across remounts', () => {
    const first = renderHook(() => useHeaderCollapsed())
    expect(first.result.current[0]).toBe(false)
    act(() => first.result.current[1](true))
    expect(first.result.current[0]).toBe(true)
    first.unmount()
    expect(renderHook(() => useHeaderCollapsed()).result.current[0]).toBe(true)
  })
})
