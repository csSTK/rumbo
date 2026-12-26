import { renderHook, act } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readPlanView, usePlanView, writePlanView } from './planView'

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('plan view storage', () => {
  it('has no choice until one is made and remembers it per trip', () => {
    expect(readPlanView('t1')).toBeNull()
    writePlanView('t1', 'days')
    expect(readPlanView('t1')).toBe('days')
    expect(readPlanView('t2')).toBeNull()
    writePlanView('t1', 'cities')
    expect(readPlanView('t1')).toBe('cities')
  })

  it('ignores a stored value it does not know', () => {
    localStorage.setItem('rumbo:plan-view:t1', 'grid')
    expect(readPlanView('t1')).toBeNull()
  })

  it('works when storage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    expect(readPlanView('t1')).toBeNull()
    expect(() => writePlanView('t1', 'days')).not.toThrow()
  })
})

describe('usePlanView', () => {
  it('reads the stored choice once the trip id is known', () => {
    writePlanView('A', 'days')
    const { result, rerender } = renderHook(({ id }) => usePlanView(id), { initialProps: { id: '' } })
    expect(result.current[0]).toBeNull()
    rerender({ id: 'A' })
    expect(result.current[0]).toBe('days')
  })

  it('follows the trip id and does not carry a choice over to another trip', () => {
    writePlanView('A', 'days')
    const { result, rerender } = renderHook(({ id }) => usePlanView(id), { initialProps: { id: 'A' } })
    expect(result.current[0]).toBe('days')
    rerender({ id: 'B' })
    expect(result.current[0]).toBeNull()
    act(() => result.current[1]('cities'))
    expect(readPlanView('B')).toBe('cities')
    expect(readPlanView('A')).toBe('days')
  })

  it('never writes under an empty id but keeps the choice for the screen', () => {
    const { result } = renderHook(() => usePlanView(''))
    act(() => result.current[1]('days'))
    expect(result.current[0]).toBe('days')
    expect(localStorage.length).toBe(0)
  })

  it('keeps the choice for the screen when storage is blocked', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    const { result } = renderHook(() => usePlanView('A'))
    act(() => result.current[1]('days'))
    expect(result.current[0]).toBe('days')
  })
})
