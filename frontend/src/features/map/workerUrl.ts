import { setWorkerUrl } from 'maplibre-gl'
// With a bundler the worker is not found next to the app chunk (MapLibre 6 looks for
// `maplibre-gl-worker.mjs` beside it), so the map would never load tiles in the built app.
// `?url` makes Vite emit the worker as a hashed asset (precached by the service worker).
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url'

setWorkerUrl(workerUrl)
