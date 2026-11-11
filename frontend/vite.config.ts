/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'
import { manifest } from './pwa-manifest.ts'

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: 'prompt',
      manifest,
      includeAssets: ['apple-touch-icon.png'],
      workbox: {
        globPatterns: ['**/*.{js,mjs,css,html,png,woff2}'],
        // Workbox silently drops precache entries above this cap (default 2 MiB), which would break
        // offline trip screens. Keep it above chunkSizeWarningLimit so no chunk can be dropped silently.
        maximumFileSizeToCacheInBytes: 3 * 1024 * 1024,
        navigateFallback: 'index.html',
        // /api is never cached: no runtimeCaching for it, and navigations to it skip the shell fallback.
        navigateFallbackDenylist: [/^\/api\//],
        runtimeCaching: [
          {
            // Offline map: the style's TileJSON and tiles from the tile host are served from the
            // `rumbo-tiles` cache, which the app fills on demand ("Make available offline", see
            // src/features/map/offlineTiles.ts). On a miss the request goes to the network. The
            // worker never writes this cache itself (the impossible header means no response
            // qualifies), so deleting a trip's tiles really removes them and nothing else piles up.
            urlPattern: ({ url }) => url.hostname === 'tiles.openfreemap.org',
            handler: 'CacheFirst',
            options: {
              cacheName: 'rumbo-tiles',
              cacheableResponse: { headers: { 'x-rumbo-never-cached': '1' } },
              matchOptions: { ignoreVary: true },
            },
          },
        ],
      },
    }),
  ],
  build: {
    // MapLibre lives in the lazily imported TripMap chunk (~1.1 MB, loaded only on trip screens, never
    // parsed on login/home). That chunk stays in the Workbox precache on purpose: offline mode is a
    // core feature, so the map must be available right after install without a warm-up. The size
    // warning is therefore raised consciously (kB) just above the TripMap chunk instead of excluding
    // it. The entry chunk shares this limit. See the precache size cap in the workbox config below.
    chunkSizeWarningLimit: 1100,
  },
  // MapLibre spawns its worker from its own bundle; pre-bundling breaks that URL in dev.
  optimizeDeps: { exclude: ['maplibre-gl'] },
  server: {
    proxy: {
      '/api': { target: 'http://localhost:8000', changeOrigin: true },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    exclude: ['**/node_modules/**', 'e2e/**'],
    setupFiles: ['./src/test/setup.ts'],
  },
})
