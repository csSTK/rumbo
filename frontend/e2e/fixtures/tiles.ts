import type { Page } from '@playwright/test'

/**
 * Answers the map style host locally. Without it the sandbox/CI network hangs the requests, the page's `load`
 * event never fires and `goto` times out under load.
 *
 * Cause of rumbo-3aq.207 (checked with a request log on phone-map: only this host is requested, TileJSON, tiles all go
 * through this route, none fails, none leaves the machine): the route and its pattern are right, and registered before the
 * first goto. The 'AJAXError: Failed to fetch (0): .../planet' lines come from navigations that tear a page down while the
 * map's TileJSON fetch is still being fulfilled (the warm-up setup leaves each route after 700 ms), and 'Target page,
 * context or browser has been closed' came from the test timeout closing a page whose software-rendered map blocked CDP
 * and the 5 s polls for tens of seconds. So the fix is the slow-machine waits (`LOAD`, `MAP_SPEC_TIMEOUT`, `doubleTap` in
 * fixtures/phone.ts), not the route.
 */
export async function blockTiles(page: Page): Promise<void> {
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.request().url().endsWith('/planet')
      ? route.fulfill({ json: { tilejson: '3.0.0', tiles: ['https://tiles.openfreemap.org/t/{z}/{x}/{y}.pbf'], minzoom: 0, maxzoom: 14 } })
      : route.fulfill({ status: 200, body: '' }),
  )
}

/**
 * For specs that never look at the map: WebGL reports unavailable, so MapLibre does not start. Its software
 * rendering otherwise takes the CPU from the page under test (Dexie live queries, sync, React renders), and
 * those late renders are what push assertions past their timeout when workers run in parallel.
 */
export async function withoutWebGL(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...rest: unknown[]) {
      if (/webgl/i.test(type)) return null
      return (getContext as (...a: unknown[]) => RenderingContext | null).call(this, type, ...rest)
    } as typeof getContext
  })
}
