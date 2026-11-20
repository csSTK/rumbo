import { describe, expect, it } from 'vitest'
import { lngLatBounds } from './fitBounds'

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
