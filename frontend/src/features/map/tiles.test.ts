import { describe, expect, it, vi } from 'vitest'
import {
  MAX_TILES,
  lngLatToTile,
  planCorridor,
  sourceTiles,
  tileUrl,
  type Tile,
} from './tiles'

const key = (t: Tile) => `${t.z}/${t.x}/${t.y}`

describe('lngLatToTile', () => {
  it('maps known coordinates to slippy-map tiles', () => {
    expect(lngLatToTile(0, 0, 1)).toEqual({ z: 1, x: 1, y: 1 })
    expect(lngLatToTile(-9.14, 38.72, 10)).toEqual({ z: 10, x: 486, y: 392 })
  })

  it('clamps poles and the antimeridian into range', () => {
    const t = lngLatToTile(180, 89.9, 3)
    expect(t.x).toBe(7)
    expect(t.y).toBe(0)
  })
})

describe('planCorridor', () => {
  const line: [number, number][] = [
    [-9.14, 38.72],
    [-8.0, 39.5],
  ]

  it('covers zoom 6 to 15 without duplicates', () => {
    const plan = planCorridor([line], [])
    const zooms = new Set(plan.tiles.map((t) => t.z))
    // Zoom 15 is drawn from the zoom 14 tiles (the source's maximum), so nothing beyond 14 is stored.
    expect([...zooms].sort((a, b) => a - b)).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14])
    expect(new Set(plan.tiles.map(key)).size).toBe(plan.tiles.length)
  })

  it('includes the tile under every point of the route and under each stop', () => {
    const stop: [number, number] = [-7.5, 38.0]
    const plan = planCorridor([line], [stop])
    const keys = new Set(plan.tiles.map(key))
    for (const [lng, lat] of [line[0], line[1], stop]) {
      expect(keys.has(key(lngLatToTile(lng, lat, 14)))).toBe(true)
      expect(keys.has(key(lngLatToTile(lng, lat, 6)))).toBe(true)
    }
    const mid = lngLatToTile(-8.57, 39.11, 12)
    expect(keys.has(key(mid))).toBe(true)
  })

  it('does not include far away tiles at high zoom', () => {
    const plan = planCorridor([line], [])
    const far = lngLatToTile(-3, 42, 14)
    expect(plan.tiles.some((t) => key(t) === key(far))).toBe(false)
  })

  it('gets thinner with zoom relative to the full world grid', () => {
    const plan = planCorridor([line], [])
    const at = (z: number) => plan.tiles.filter((t) => t.z === z).length
    expect(at(14)).toBeGreaterThan(at(13))
    expect(at(6)).toBeLessThan(20)
  })

  it('estimates bytes from the tile count and flags a corridor over the cap', () => {
    const small = planCorridor([line], [])
    expect(small.count).toBe(small.tiles.length)
    expect(small.estimatedBytes).toBeGreaterThan(0)
    expect(small.overCap).toBe(false)
    const huge = planCorridor(
      [
        [
          [-9, 37],
          [24, 60],
        ],
      ],
      [],
    )
    expect(huge.count).toBeGreaterThan(MAX_TILES)
    expect(huge.overCap).toBe(true)
  })

  it('stops planning early once over the cap, without building the full set', () => {
    const long: [number, number][] = Array.from({ length: 200 }, (_, i) => [-9 + i * 0.5, 37 + i * 0.1])
    const add = vi.spyOn(Set.prototype, 'add')
    let plan
    try {
      plan = planCorridor([long], [])
      expect(plan.overCap).toBe(true)
      expect(plan.count).toBeGreaterThan(MAX_TILES)
      expect(plan.tiles).toEqual([])
      expect(add.mock.calls.length).toBeLessThan(MAX_TILES * 10)
    } finally {
      add.mockRestore()
    }
  })

  it('handles a single stop and nothing at all', () => {
    expect(planCorridor([], [[2.35, 48.85]]).tiles.length).toBeGreaterThan(10)
    expect(planCorridor([], []).tiles).toEqual([])
  })
})

describe('sourceTiles', () => {
  it('collapses zoom above the source maximum into its parent tile, deduplicated', () => {
    const tiles: Tile[] = [
      { z: 14, x: 10, y: 10 },
      { z: 15, x: 20, y: 20 },
      { z: 15, x: 21, y: 21 },
      { z: 15, x: 22, y: 20 },
    ]
    const out = sourceTiles(tiles, 14)
    expect(out.map(key).sort()).toEqual(['14/10/10', '14/11/10'])
  })
})

describe('tileUrl', () => {
  it('fills the template', () => {
    expect(tileUrl('https://t.example/{z}/{x}/{y}.pbf', { z: 3, x: 4, y: 5 })).toBe(
      'https://t.example/3/4/5.pbf',
    )
  })
})
