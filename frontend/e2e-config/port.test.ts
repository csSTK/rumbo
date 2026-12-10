import { describe, expect, it } from 'vitest'
import { e2ePort } from './port'

describe('e2ePort', () => {
  it('picks a port in 20000-39998 so the preview port (+1) stays in range', () => {
    for (const r of [0, 0.5, 0.999999]) {
      const port = e2ePort({}, () => r)
      expect(port).toBeGreaterThanOrEqual(20000)
      expect(port).toBeLessThanOrEqual(39998)
    }
    expect(e2ePort({}, () => 0)).toBe(20000)
    expect(e2ePort({}, () => 0.999999)).toBe(39998)
  })

  it('gives two runs in one checkout different ports when their random draws differ', () => {
    expect(e2ePort({}, () => 0.1)).not.toBe(e2ePort({}, () => 0.2))
  })

  it('honours E2E_PORT over the random draw', () => {
    expect(e2ePort({ E2E_PORT: '4321' }, () => 0.5)).toBe(4321)
  })

  it('rejects an invalid E2E_PORT', () => {
    expect(() => e2ePort({ E2E_PORT: 'abc' })).toThrow()
    expect(() => e2ePort({ E2E_PORT: '70000' })).toThrow()
  })
})
