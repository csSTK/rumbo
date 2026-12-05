import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readPanelExpanded, usePanelExpanded, writePanelExpanded } from './panelExpand'

const KEY = 'rumbo:trip-panel-expanded'

afterEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('panelExpand', () => {
  it('reads as compact when nothing is stored', () => {
    expect(readPanelExpanded()).toBe(false)
  })

  it('stores and reads the expanded state', () => {
    writePanelExpanded(true)
    expect(localStorage.getItem(KEY)).toBe('1')
    expect(readPanelExpanded()).toBe(true)
    writePanelExpanded(false)
    expect(localStorage.getItem(KEY)).toBeNull()
    expect(readPanelExpanded()).toBe(false)
  })

  it('reads an invalid stored value as compact', () => {
    localStorage.setItem(KEY, 'yes')
    expect(readPanelExpanded()).toBe(false)
  })

  it('reads as compact and does not throw when storage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied') })
    expect(readPanelExpanded()).toBe(false)
    expect(() => writePanelExpanded(true)).not.toThrow()
  })

  it('the hook updates its state and persists it across remounts', () => {
    const first = renderHook(() => usePanelExpanded())
    expect(first.result.current[0]).toBe(false)
    act(() => first.result.current[1](true))
    expect(first.result.current[0]).toBe(true)
    first.unmount()
    expect(renderHook(() => usePanelExpanded()).result.current[0]).toBe(true)
  })
})
