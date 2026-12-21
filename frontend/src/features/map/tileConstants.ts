// Offline map constants shared by the app (mapStyle.ts, offlineTiles.ts) and the service worker
// (sw.ts). DOM-free and import-free on purpose: the worker project compiles without the DOM lib.

/** TileJSON of the keyless OpenFreeMap vector tiles (what the style and offline download read). */
export const TILEJSON_URL = 'https://tiles.openfreemap.org/planet'

/** Cache Storage cache of offline map tiles, written by the app and read by the service worker. */
export const TILE_CACHE_NAME = 'rumbo-tiles'
