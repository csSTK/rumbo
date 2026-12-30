import { describe, expect, it } from 'vitest'
import { lngLatBounds, planarBbox } from './fitBounds'

describe('lngLatBounds', () => {
  it('is the plain min/max box when nothing wraps', () => {
    expect(lngLatBounds([[9.99, 53.63], [116.4, 40.08], [-9.14, 38.72]])).toEqual([[-9.14, 38.72], [116.4, 53.63]])
  })

  it('takes the narrower way across the antimeridian for Tokyo and Los Angeles', () => {
    const [[west, south], [east, north]] = lngLatBounds([[139.69, 35.68], [-118.24, 34.05]])
    expect(west).toBeCloseTo(139.69)
    expect(east).toBeCloseTo(-118.24 + 360)
    expect([south, north]).toEqual([34.05, 35.68])
  })

  it('handles one point', () => {
    expect(lngLatBounds([[5, 6]])).toEqual([[5, 6], [5, 6]])
  })
})

describe('planarBbox', () => {
  it('keeps a box whose west edge is not east of its east edge', () => {
    expect(planarBbox([9.7, 53.4, 10.3, 53.7])).toEqual([9.7, 53.4, 10.3, 53.7])
  })

  it('ignores a box that crosses the antimeridian (min_lon > max_lon)', () => {
    expect(planarBbox([139.5, 35.5, -118.5, 34.2])).toBeNull()
  })

  it('is null without a box', () => {
    expect(planarBbox(null)).toBeNull()
    expect(planarBbox(undefined)).toBeNull()
  })
})
