import { describe, expect, it } from 'vitest'
import { project, snapHeights, snapTarget } from './sheetSnap'

describe('snapHeights', () => {
  it('orders peek < half < full for a phone viewport', () => {
    const h = snapHeights(844)
    expect(h.peek).toBeLessThan(h.half)
    expect(h.half).toBeLessThan(h.full)
    expect(h.full).toBeLessThanOrEqual(844)
  })
})

describe('snapTarget', () => {
  const h = snapHeights(800)

  it('settles on the nearest snap point when released at rest', () => {
    expect(snapTarget(h, h.half + 10, 0)).toBe('half')
    expect(snapTarget(h, h.peek + 5, 0)).toBe('peek')
    expect(snapTarget(h, h.full - 5, 0)).toBe('full')
  })

  it('throws the sheet with a flick: velocity projects the resting point', () => {
    // dragging up (height grows) at 2000 px/s from just above peek reaches full
    expect(snapTarget(h, h.peek + 20, 2000)).toBe('full')
    expect(snapTarget(h, h.full - 20, -2000)).toBe('peek')
  })
})

describe('project', () => {
  it('is zero without velocity and grows with it', () => {
    expect(project(0)).toBe(0)
    expect(project(1000)).toBeGreaterThan(project(500))
  })
})
