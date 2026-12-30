// Service worker (vite-plugin-pwa, strategy injectManifest). Behaves like the former generated
// worker (precache, app-shell navigation fallback, offline map tiles, prompt-to-update) and adds
// web push plus notification clicks (see sw-push.ts).
import { CacheableResponsePlugin } from 'workbox-cacheable-response'
import { cleanupOutdatedCaches, createHandlerBoundToURL, precacheAndRoute } from 'workbox-precaching'
import { NavigationRoute, registerRoute } from 'workbox-routing'
import { CacheFirst, NetworkFirst } from 'workbox-strategies'
import { PHOTO_THUMB_CACHE, PHOTO_THUMB_PATH, createPhotoThumbGuard, handlePhotoThumbPurge } from './shared/offline/photoThumbs'
import { COUNTRIES_CACHE, countriesPlugins, isCountriesChunk } from './sw-countries'
import { shellHandler } from './sw-shell'
import { tileJsonPlugins } from './sw-tilejson'
import { handleNotificationClick, handlePush, type PushScope } from './sw-push'
import { TILE_CACHE_NAME, TILEJSON_URL } from './features/map/tileConstants'

declare const self: ServiceWorkerGlobalScope & { __WB_MANIFEST: Array<string | { url: string; revision: string | null }> }

precacheAndRoute(self.__WB_MANIFEST, { ignoreURLParametersMatching: [/^utm_/, /^fbclid$/] })
cleanupOutdatedCaches()

// App shell for navigations. /api is never answered with the shell (only photo thumbnails are cached, below).
// /shared/ and /join/ get Referrer-Policy: no-referrer added to the shell (see sw-shell.ts).
registerRoute(new NavigationRoute(shellHandler(createHandlerBoundToURL('index.html')), { denylist: [/^\/api\//] }))

// Offline map: the style's TileJSON and tiles from the tile host are served from the `rumbo-tiles`
// cache, which the app fills on demand ("Make available offline", see src/features/map/offlineTiles.ts).
// The worker never creates entries in this cache itself, so deleting a trip's tiles really removes them.
//
// The TileJSON names the current tile version path and OpenFreeMap retires old ones, so a cached copy
// must not win while online (a stale copy blanks the basemap): it is NetworkFirst, falling back to the
// cache offline or after a few seconds. A fresh 200 overwrites the cached TileJSON only when an entry
// already exists; otherwise nothing is written, and non-200 responses never replace the cached copy.
// TILEJSON_URL and TILE_CACHE_NAME come from the DOM-free module shared with the app (see tileConstants.ts).
const TILEJSON_NETWORK_TIMEOUT_SECONDS = 4
registerRoute(
  ({ url }) => url.href === TILEJSON_URL,
  new NetworkFirst({
    cacheName: TILE_CACHE_NAME,
    networkTimeoutSeconds: TILEJSON_NETWORK_TIMEOUT_SECONDS,
    matchOptions: { ignoreVary: true },
    plugins: tileJsonPlugins(() => caches.open(TILE_CACHE_NAME)),
  }),
)

// Tiles and label glyphs (the app stores both, see glyphUrls in tileConstants.ts): cache-first, on
// a miss the network; nothing is written by the worker (the impossible header means no response
// qualifies).
registerRoute(
  ({ url }) => url.hostname === 'tiles.openfreemap.org',
  new CacheFirst({
    cacheName: TILE_CACHE_NAME,
    plugins: [new CacheableResponsePlugin({ headers: { 'x-rumbo-never-cached': '1' } })],
    matchOptions: { ignoreVary: true },
  }),
)

// "Where I've been": the Natural Earth countries chunk stays out of the precache (vite.config.ts) and is
// cached at runtime when the page loads it online, so the country fill also paints offline. Cache-first
// (the file name has a content hash); older hashed versions are deleted when a new one is stored. Public
// geometry, no user data: sign-out does not need to wipe it.
registerRoute(
  ({ url }) => isCountriesChunk(url, self.location.origin),
  new CacheFirst({
    cacheName: COUNTRIES_CACHE,
    plugins: [new CacheableResponsePlugin({ statuses: [200] }), ...countriesPlugins(() => caches.open(COUNTRIES_CACHE))],
  }),
)

// Journal photo thumbnails: the only /api responses the worker caches (GET, 200 only). A photo's
// thumbnail never changes (new id per upload), so cache-first; the cache is wiped on sign-out and
// per trip when membership is lost (see photoThumbs.ts); a purge message makes fetches in flight
// at that moment skip the cache. Full-size photos are not cached.
const thumbGuard = createPhotoThumbGuard()
registerRoute(
  ({ url, request }) => request.method === 'GET' && PHOTO_THUMB_PATH.test(url.pathname),
  new CacheFirst({
    cacheName: PHOTO_THUMB_CACHE,
    plugins: [thumbGuard.plugin, new CacheableResponsePlugin({ statuses: [200] })],
  }),
)

// registerType 'prompt': a new worker waits until the page asks it to take over (UpdatePrompt).
self.addEventListener('message', (event) => {
  if (handlePhotoThumbPurge(event, thumbGuard)) return
  if ((event.data as { type?: string } | null)?.type === 'SKIP_WAITING') void self.skipWaiting()
})

const scope = self as unknown as PushScope
self.addEventListener('push', (event) => handlePush(event, scope))
self.addEventListener('notificationclick', (event) => handleNotificationClick(event, scope))
