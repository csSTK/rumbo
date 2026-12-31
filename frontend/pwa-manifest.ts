import type { ManifestOptions } from 'vite-plugin-pwa'

/**
 * Web app manifest. Colors are the light Glass Coast tokens from
 * src/shared/styles/tokens.css (a manifest cannot follow the color scheme):
 * theme_color = --color-accent (browser/title bar), background_color = --color-bg (splash).
 * Icons are generated placeholders until the logo is decided (docs/DESIGN.md).
 * The description stays English on purpose: the manifest is one static file for every language and is read by the
 * browser at install time, not per user (decision in docs/DESIGN.md, "Manifest and HTML language").
 */
export const manifest: Partial<ManifestOptions> = {
  name: 'Rumbo',
  short_name: 'Rumbo',
  description: 'Plan road trips, backpacking and city trips together, offline-ready.',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  orientation: 'portrait',
  theme_color: '#0b6e8f',
  background_color: '#f3f7f8',
  icons: [
    { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
    { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
}
