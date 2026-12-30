import { describe, expect, it } from 'vitest'
import { rubberBand } from './rubberBand'

describe('rubberBand', () => {
  it('is the identity inside the range', () => {
    expect(rubberBand(100, 50, 200)).toBe(100)
    expect(rubberBand(50, 50, 200)).toBe(50)
    expect(rubberBand(200, 50, 200)).toBe(200)
  })

  it('resists past the limits, monotonic and bounded', () => {
    const a = rubberBand(250, 50, 200)
    const b = rubberBand(400, 50, 200)
    expect(a).toBeGreaterThan(200)
    expect(a - 200).toBeLessThan(50)
    expect(b).toBeGreaterThan(a)
    expect(b - 200).toBeLessThan(150)
    expect(rubberBand(1e6, 50, 200)).toBeLessThan(200 + 150)
    const c = rubberBand(0, 50, 200)
    expect(c).toBeLessThan(50)
    expect(50 - c).toBeLessThan(150)
  })

  it('matches the formula', () => {
    expect(rubberBand(210, 50, 200)).toBeCloseTo(200 + (1 - 1 / ((0.55 * 10) / 150 + 1)) * 150)
  })
})
