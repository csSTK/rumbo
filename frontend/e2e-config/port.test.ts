import { describe, expect, it } from 'vitest'
import { e2ePort } from './port'

describe('e2ePort', () => {
  it('stays within 20000-39999', () => {
    for (const dir of ['/a', '/Users/x/rumbo', '/Users/x/rumbo-rumbo-l59', '/tmp/☃']) {
      const port = e2ePort(dir, {})
      expect(port).toBeGreaterThanOrEqual(20000)
      expect(port).toBeLessThanOrEqual(39999)
    }
  })

  it('is stable for the same path', () => {
    expect(e2ePort('/x/rumbo', {})).toBe(e2ePort('/x/rumbo', {}))
  })

  it('gives different worktrees different ports', () => {
    expect(e2ePort('/x/rumbo/frontend', {})).not.toBe(e2ePort('/x/rumbo-rumbo-l59/frontend', {}))
  })

  it('honours E2E_PORT', () => {
    expect(e2ePort('/x/rumbo', { E2E_PORT: '4321' })).toBe(4321)
  })

  it('rejects an invalid E2E_PORT', () => {
    expect(() => e2ePort('/x', { E2E_PORT: 'abc' })).toThrow()
  })
})
