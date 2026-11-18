// Service worker (vite-plugin-pwa, strategy injectManifest). Behaves like the former generated
// worker (precache, app-shell navigation fallback, offline map tiles, prompt-to-update) and adds
// web push plus notification clicks (see sw-push.ts).
import { CacheableResponsePlugin } from 'workbox-cacheable-response'
import { cleanupOutdatedCaches, createHandlerBoundToURL, precacheAndRoute } from 'workbox-precaching'
import { NavigationRoute, registerRoute } from 'workbox-routing'
import { CacheFirst } from 'workbox-strategies'
import { PHOTO_THUMB_CACHE, PHOTO_THUMB_PATH, createPhotoThumbGuard, handlePhotoThumbPurge } from './shared/offline/photoThumbs'
import { handleNotificationClick, handlePush, type PushScope } from './sw-push'

declare const self: ServiceWorkerGlobalScope & { __WB_MANIFEST: Array<string | { url: string; revision: string | null }> }

precacheAndRoute(self.__WB_MANIFEST, { ignoreURLParametersMatching: [/^utm_/, /^fbclid$/] })
cleanupOutdatedCaches()

// App shell for navigations. /api is never answered with the shell (only photo thumbnails are cached, below).
registerRoute(new NavigationRoute(createHandlerBoundToURL('index.html'), { denylist: [/^\/api\//] }))

// Offline map: the style's TileJSON and tiles from the tile host are served from the `rumbo-tiles`
// cache, which the app fills on demand ("Make available offline", see src/features/map/offlineTiles.ts).
// On a miss the request goes to the network. The worker never writes this cache itself (the impossible
// header means no response qualifies), so deleting a trip's tiles really removes them.
registerRoute(
  ({ url }) => url.hostname === 'tiles.openfreemap.org',
  new CacheFirst({
    cacheName: 'rumbo-tiles',
    plugins: [new CacheableResponsePlugin({ headers: { 'x-rumbo-never-cached': '1' } })],
    matchOptions: { ignoreVary: true },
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
