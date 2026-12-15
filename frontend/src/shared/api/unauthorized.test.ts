import { afterEach, describe, expect, it, vi } from 'vitest'
import { onUnauthorized, reportUnauthorized } from './unauthorized'

let off: (() => void) | null = null
afterEach(() => off?.())

describe('reportUnauthorized exemptions', () => {
  it.each(['/auth/me', '/shared/tok', '/join/tok'])('does not treat a 401 on %s as a lost session', (path) => {
    const handler = vi.fn()
    off = onUnauthorized(handler)
    reportUnauthorized(path)
    expect(handler).not.toHaveBeenCalled()
  })

  it('still reports a 401 on a path that only contains /join', () => {
    const handler = vi.fn()
    off = onUnauthorized(handler)
    reportUnauthorized('/trips/x/join')
    expect(handler).toHaveBeenCalledWith('/trips/x/join')
  })

  it('reports a 401 on a normal path', () => {
    const handler = vi.fn()
    off = onUnauthorized(handler)
    reportUnauthorized('/trips')
    expect(handler).toHaveBeenCalledWith('/trips')
  })
})
