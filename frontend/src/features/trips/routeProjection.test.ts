import { describe, expect, it } from 'vitest'
import { projectPoints } from './routeProjection'

const SIZE = { width: 200, height: 100, padding: 10 }

describe('projectPoints', () => {
  it('returns nothing for no points', () => {
    expect(projectPoints([], SIZE)).toEqual([])
  })

  it('keeps every point inside the padded box', () => {
    const pts = projectPoints([[-9.14, 38.72], [-8.6, 41.15], [-7.9, 40.2]], SIZE)
    for (const [x, y] of pts) {
      expect(x).toBeGreaterThanOrEqual(10 - 1e-9)
      expect(x).toBeLessThanOrEqual(190 + 1e-9)
      expect(y).toBeGreaterThanOrEqual(10 - 1e-9)
      expect(y).toBeLessThanOrEqual(90 + 1e-9)
    }
  })

  it('puts north above south and east right of west, in input order', () => {
    const [sw, ne] = projectPoints([[0, 0], [1, 1]], SIZE)
    expect(ne[0]).toBeGreaterThan(sw[0])
    expect(ne[1]).toBeLessThan(sw[1])
  })

  it('fits a tall route to the height and centres it horizontally', () => {
    const [a, b] = projectPoints([[0, 0], [0, 2]], SIZE)
    expect(a[1]).toBeCloseTo(90)
    expect(b[1]).toBeCloseTo(10)
    expect(a[0]).toBeCloseTo(100)
  })

  it('centres a single point', () => {
    expect(projectPoints([[5, 5]], SIZE)).toEqual([[100, 50]])
  })

  it('does not stretch: equal degrees are narrower in x at high latitude', () => {
    const [a, b, c] = projectPoints([[0, 60], [1, 60], [0, 61]], { width: 400, height: 400, padding: 0 })
    expect(b[0] - a[0]).toBeLessThan(a[1] - c[1])
  })
})
