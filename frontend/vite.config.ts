/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'
import { previewReferrerPolicy, securityHeaders } from './e2e-config/securityHeaders.ts'
import { manifest } from './pwa-manifest.ts'

export default defineConfig({
  plugins: [
    react(),
    previewReferrerPolicy(fileURLToPath(new URL('.', import.meta.url))),
    VitePWA({
      registerType: 'prompt',
      manifest,
      includeAssets: ['apple-touch-icon.png', 'favicon.svg', 'favicon.ico'],
      // Custom worker (src/sw.ts): precache, navigation fallback, offline map tiles and web push.
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      injectManifest: {
        globPatterns: ['**/*.{js,mjs,css,html,png,woff2}'],
        // Workbox silently drops precache entries above this cap (default 2 MiB), which would break
        // offline trip screens. Keep it above chunkSizeWarningLimit so no chunk can be dropped silently.
        maximumFileSizeToCacheInBytes: 3 * 1024 * 1024,
        // The Natural Earth countries GeoJSON (features/visited, lazy chunk named after its file) is only
        // needed on the 'where I've been' map, online; it stays out of the precache.
        globIgnores: ['**/countries110m-*.js'],
      },
    }),
  ],
  build: {
    // MapLibre lives in the lazily imported TripMap chunk (~1.1 MB, loaded only on trip screens, never
    // parsed on login/home). That chunk stays in the Workbox precache on purpose: offline mode is a
    // core feature, so the map must be available right after install without a warm-up. The size
    // warning is therefore raised consciously (kB) just above the TripMap chunk instead of excluding
    // it. The entry chunk shares this limit. See the precache size cap in the injectManifest config above.
    chunkSizeWarningLimit: 1100,
  },
  // MapLibre spawns its worker from its own bundle; pre-bundling breaks that URL in dev.
  optimizeDeps: { exclude: ['maplibre-gl'] },
  // The PWA e2e project runs the production build under the same headers as the web image.
  preview: { headers: securityHeaders(fileURLToPath(new URL('.', import.meta.url))) },
  server: {
    // Set by the e2e web server (playwright.config.ts): no reloads while the suite runs.
    ...(process.env.E2E_NO_WATCH ? { watch: null } : {}),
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
