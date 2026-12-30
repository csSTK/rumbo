import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FONT, FONT_BOLD, GLYPH_RANGES, GLYPHS_URL, TILE_CACHE_NAME, TILEJSON_URL, glyphUrls } from './tileConstants'
import { TILE_CACHE } from './offlineTiles'
import { buildMapStyle, GLYPHS_URL as STYLE_GLYPHS_URL, TILEJSON_URL as STYLE_TILEJSON_URL } from './mapStyle'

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

  it('lists a glyph URL per font stack and range, including the stacks the style uses', () => {
    const urls = glyphUrls()
    expect(urls).toHaveLength(2 * GLYPH_RANGES.length)
    expect(urls).toContain('https://tiles.openfreemap.org/fonts/Noto%20Sans%20Regular/0-255.pbf')
    expect(urls).toContain('https://tiles.openfreemap.org/fonts/Noto%20Sans%20Bold/0-255.pbf')
    expect(GLYPH_RANGES).toEqual(expect.arrayContaining(['0-255', '256-511']))
    expect(STYLE_GLYPHS_URL).toBe(GLYPHS_URL)
    const colors = { land: 'a', water: 'b', road: 'c', label: 'd', labelHalo: 'e', route: 'f', routeEstimate: 'g', transport: 'h' }
    const used = new Set(
      buildMapStyle(colors).layers.flatMap((l) => {
        const font = (l as { layout?: { 'text-font'?: string[] } }).layout?.['text-font']
        return font ? [font.join(',')] : []
      }),
    )
    for (const stack of used) expect([FONT.join(','), FONT_BOLD.join(',')]).toContain(stack)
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
