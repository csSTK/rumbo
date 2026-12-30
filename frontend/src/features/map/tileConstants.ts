// Offline map constants shared by the app (mapStyle.ts, offlineTiles.ts) and the service worker
// (sw.ts). DOM-free and import-free on purpose: the worker project compiles without the DOM lib.

/** TileJSON of the keyless OpenFreeMap vector tiles (what the style and offline download read). */
export const TILEJSON_URL = 'https://tiles.openfreemap.org/planet'

/** Cache Storage cache of offline map tiles, written by the app and read by the service worker. */
export const TILE_CACHE_NAME = 'rumbo-tiles'

/** OpenFreeMap glyph PBFs (same host as the tiles). The style reads them; offline downloads store them. */
export const GLYPHS_URL = 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf'

/** Font stacks the map style uses for labels (mapStyle.ts reads them from here). */
export const FONT = ['Noto Sans Regular']
export const FONT_BOLD = ['Noto Sans Bold']

/**
 * Only Latin ranges are stored, so names without a Latin form (Greek, Cyrillic, CJK, Arabic) stay
 * unlabelled offline; online they load on demand as before.
 */
/** Glyph ranges stored for offline maps: Basic Latin + Latin-1, Latin Extended A/B, IPA, Latin Extended Additional, general punctuation. */
export const GLYPH_RANGES = ['0-255', '256-511', '512-767', '7680-7935', '8192-8447']

/** Every glyph PBF URL the style needs offline (one per font stack and range). */
export function glyphUrls(): string[] {
  const stacks = [FONT, FONT_BOLD].map((f) => encodeURIComponent(f.join(',')))
  return stacks.flatMap((stack) =>
    GLYPH_RANGES.map((range) => GLYPHS_URL.replace('{fontstack}', stack).replace('{range}', range)),
  )
}

/** True for a glyph PBF URL (these are not tiles and do not follow the tile template). */
export function isGlyphUrl(url: string): boolean {
  return url.startsWith('https://tiles.openfreemap.org/fonts/')
}
