import { describe, expect, it } from 'vitest'
import { geodesicSegments, greatCirclePoint } from './geodesic'

const HAM: [number, number] = [9.99, 53.63]
const PEK: [number, number] = [116.4, 40.08]

describe('geodesicSegments', () => {
  it('starts and ends at the two places', () => {
    const [segment] = geodesicSegments(HAM, PEK)
    expect(segment[0]).toEqual(HAM)
    expect(segment.at(-1)).toEqual(PEK)
  })

  it('bends north of the straight line for Hamburg to Beijing', () => {
    const [mid] = [greatCirclePoint(HAM, PEK, 0.5)]
    const straightLat = (HAM[1] + PEK[1]) / 2
    expect(mid[1]).toBeGreaterThan(straightLat + 5)
    expect(geodesicSegments(HAM, PEK)).toHaveLength(1)
  })

  it('splits an arc that crosses the antimeridian into two segments at +-180', () => {
    const tokyo: [number, number] = [139.7, 35.7]
    const la: [number, number] = [-118.4, 33.9]
    const segments = geodesicSegments(tokyo, la)
    expect(segments).toHaveLength(2)
    expect(segments[0][0]).toEqual(tokyo)
    expect(segments[0].at(-1)![0]).toBe(180)
    expect(segments[1][0][0]).toBe(-180)
    expect(segments[1].at(-1)).toEqual(la)
    expect(segments.flat().every(([lon]) => lon >= -180 && lon <= 180)).toBe(true)
    expect(segments[0].at(-1)![1]).toBeCloseTo(segments[1][0][1], 6)
  })

  it('returns one two-point segment for identical places', () => {
    expect(geodesicSegments(HAM, HAM)).toEqual([[HAM, HAM]])
  })
})
