import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useOnlineStatus } from './useOnlineStatus'

afterEach(() => vi.restoreAllMocks())

it('follows the browser online and offline events', () => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
  const { result } = renderHook(() => useOnlineStatus())
  expect(result.current).toBe(true)
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  act(() => void window.dispatchEvent(new Event('offline')))
  expect(result.current).toBe(false)
})

// The next two tests run in order on purpose: the first goes offline without restoring anything,
// the second must still start online (src/test/setup.ts restores navigator.onLine after each test).
it('goes offline in a test that does not restore the connection', () => {
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: false })
  const { result } = renderHook(() => useOnlineStatus())
  expect(result.current).toBe(false)
})

it('starts online in the next test after an offline test', () => {
  const { result } = renderHook(() => useOnlineStatus())
  expect(result.current).toBe(true)
})
