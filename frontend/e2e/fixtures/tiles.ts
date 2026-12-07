import type { Page } from '@playwright/test'

/**
 * Answers the map style host locally. Without it the sandbox/CI network hangs the requests, the page's `load`
 * event never fires and `goto` times out under load.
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
