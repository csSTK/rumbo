import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { TILE_CACHE_NAME, TILEJSON_URL } from './tileConstants'
import { TILE_CACHE } from './offlineTiles'
import { TILEJSON_URL as STYLE_TILEJSON_URL } from './mapStyle'

const read = (rel: string) => readFileSync(resolve(__dirname, '../../', rel), 'utf8')

describe('tileConstants', () => {
  it('names the OpenFreeMap TileJSON and the rumbo-tiles cache', () => {
    expect(TILEJSON_URL).toBe('https://tiles.openfreemap.org/planet')
    expect(TILE_CACHE_NAME).toBe('rumbo-tiles')
  })

  it('is the one copy: mapStyle and offlineTiles re-export it', () => {
    expect(STYLE_TILEJSON_URL).toBe(TILEJSON_URL)
    expect(TILE_CACHE).toBe(TILE_CACHE_NAME)
  })

  it('is imported by the service worker instead of repeating the literals', () => {
    const sw = read('sw.ts')
    expect(sw).toContain("from './features/map/tileConstants'")
    expect(sw).not.toContain("'rumbo-tiles'")
    expect(sw).not.toContain('tiles.openfreemap.org/planet')
  })

  it('is DOM-free, so the worker project can compile it', () => {
    const source = read('features/map/tileConstants.ts')
    expect(source).not.toMatch(/\b(document|window|getComputedStyle)\b/)
    expect(source).not.toMatch(/^import /m)
  })
})
