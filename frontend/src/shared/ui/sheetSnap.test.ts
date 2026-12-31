import { describe, expect, it } from 'vitest'
import { project, snapHeights, snapTarget } from './sheetSnap'

describe('snapHeights', () => {
  it('orders peek < half < full for a phone viewport', () => {
    const h = snapHeights(844)
    expect(h.peek).toBeLessThan(h.half)
    expect(h.half).toBeLessThan(h.full)
    expect(h.full).toBeLessThanOrEqual(844)
  })

  it('keeps the unreserved heights as viewport fractions', () => {
    expect(snapHeights(800)).toEqual({ peek: 176, half: 400, full: 800 })
  })

  it('lets full reach the bottom of the compact header', () => {
    // 844px phone, 64px compact header + 88px bar clearance: full is not capped at 80%
    expect(snapHeights(844, 64 + 88).full).toBe(844 - 152)
    expect(snapHeights(844, 64 + 88).full).toBeGreaterThan(844 * 0.8)
  })

  it('caps full at the viewport minus the reserved header and bar clearance on a short phone', () => {
    // 375x667: header ~190px + bar clearance ~88px leave 389px; 80% (534px) would cover the header
    const h = snapHeights(667, 190 + 88)
    expect(h.full).toBe(667 - 278)
    expect(h.half).toBeLessThanOrEqual(h.full)
    expect(h.peek).toBeLessThanOrEqual(h.half)
  })

  it('never goes negative when the reserved space exceeds the viewport', () => {
    expect(snapHeights(300, 400).full).toBe(0)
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

  it('a fast upward fling from half reaches full', () => {
    expect(snapTarget(h, h.half, 2500)).toBe('full')
  })

  it('a drag down from full returns to half', () => {
    expect(snapTarget(h, h.full, -900)).toBe('half')
    expect(snapTarget(h, h.half + 30, 0)).toBe('half')
  })
})

describe('project', () => {
  it('is zero without velocity and grows with it', () => {
    expect(project(0)).toBe(0)
    expect(project(1000)).toBeGreaterThan(project(500))
  })
})
