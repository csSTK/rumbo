import { expect, type Locator, type Page } from '@playwright/test'

/** Waits for things that depend on a cold dev server and a software-rendered map; a slow machine needs far more than the 5 s default. */
export const LOAD = 60_000
/** Test timeout of the map gesture specs: page load, sync and software WebGL on a slow machine. */
export const MAP_SPEC_TIMEOUT = 180_000

export { blockTiles } from './tiles'

export async function center(marker: Locator) {
  const box = await marker.boundingBox()
  if (!box) throw new Error('marker not visible')
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}

export type Point = { x: number; y: number }

/** Real touch input through CDP: each finger is a list of positions, moved in lockstep. */
export async function touch(page: Page, fingers: Point[][]) {
  const cdp = await page.context().newCDPSession(page)
  const at = (i: number) => fingers.map((f, id) => ({ ...f[i], id }))
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(0) })
  for (let i = 1; i < fingers[0].length; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(i) })
    await page.waitForTimeout(16)
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await cdp.detach()
}

/**
 * Two quick taps, stamped in advance. The map only accepts a double tap when the second tap follows the first
 * within a fraction of a second, measured on the event timestamps. On a slow machine the software-rendered
 * map blocks the page for a second at a time and CDP round trips take as long, so taps sent one after the
 * other (each awaited, or each in its own session) arrive too far apart and count as two single taps. Explicit
 * timestamps make the gap independent of how fast the machine delivers the events.
 */
export async function doubleTap(page: Page, at: Point) {
  const cdp = await page.context().newCDPSession(page)
  const start = Date.now() / 1000
  const touchPoints = [{ ...at, id: 0 }]
  const events = [
    { type: 'touchStart' as const, touchPoints, timestamp: start },
    { type: 'touchEnd' as const, touchPoints: [], timestamp: start + 0.04 },
    { type: 'touchStart' as const, touchPoints, timestamp: start + 0.12 },
    { type: 'touchEnd' as const, touchPoints: [], timestamp: start + 0.16 },
  ]
  for (const event of events) await cdp.send('Input.dispatchTouchEvent', event)
  await cdp.detach()
}

export function line(from: Point, to: Point, steps = 12): Point[] {
  return Array.from({ length: steps + 1 }, (_, i) => ({
    x: from.x + ((to.x - from.x) * i) / steps,
    y: from.y + ((to.y - from.y) * i) / steps,
  }))
}

/** Waits until the marker stops moving (the initial fit and any animation are done). */
export async function settled(marker: Locator) {
  let last = await center(marker)
  let still = 0
  while (still < 5) {
    await marker.page().waitForTimeout(100)
    const now = await center(marker)
    still = Math.hypot(now.x - last.x, now.y - last.y) < 0.5 ? still + 1 : 0
    last = now
  }
}


/** Drag, pinch and double tap on the map at `area`; the markers `first` and `second` show the view moving. */
export async function mapGestures(page: Page, first: Locator, second: Locator, area: Point) {
  await settled(first)
  // The map must be reachable: nothing but the canvas sits at the gesture point.
  expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.className, area)).toContain('maplibregl-canvas')
  const start = await center(first)

  // One-finger drag moves the map.
  await touch(page, [line(area, { x: area.x + 80, y: area.y + 20 })])
  await expect.poll(async () => (await center(first)).x - start.x, { message: 'drag moved the map', timeout: LOAD }).toBeGreaterThan(40)
  await settled(first)
  const dragged = await center(first)

  // The view is not reset afterwards.
  await page.waitForTimeout(1500)
  const later = await center(first)
  expect(Math.abs(later.x - dragged.x)).toBeLessThan(2)

  const spread = async () => {
    const [a, b] = [await center(first), await center(second)]
    return Math.hypot(a.x - b.x, a.y - b.y)
  }
  // Pinch out zooms in: the two markers move apart.
  const gap = await spread()
  await touch(page, [line({ x: area.x - 20, y: area.y }, { x: area.x - 90, y: area.y }), line({ x: area.x + 20, y: area.y }, { x: area.x + 90, y: area.y })])
  await expect.poll(spread, { message: 'pinch zoomed in', timeout: LOAD }).toBeGreaterThan(gap * 1.3)
  await settled(first)

  // Double tap zooms in.
  const before = await spread()
  await doubleTap(page, area)
  await expect.poll(spread, { message: 'double tap zoomed in', timeout: LOAD }).toBeGreaterThan(before * 1.3)
}

/** Resolves once the page has stopped scrolling (momentum done): no change for several animation frames. */
export async function scrollIdle(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        let last = scrollY
        let still = 0
        const frame = () => {
          if (scrollY === last) {
            if (++still >= 8) return resolve()
          } else {
            still = 0
            last = scrollY
          }
          requestAnimationFrame(frame)
        }
        frame()
      }),
  )
}

/** Resolves once the app has rendered something into #root (not the blank page of a loading app). */
export async function appRendered(page: Page) {
  await page.waitForFunction(() => (document.getElementById('root')?.innerText ?? '').trim().length > 0)
}

/** Bounding box of `locator` once it has stopped moving (entrance animation or spring done). */
export async function boxSettled(locator: Locator) {
  await locator.evaluate(
    (el) =>
      new Promise<void>((resolve) => {
        let last = JSON.stringify(el.getBoundingClientRect())
        let still = 0
        const frame = () => {
          const now = JSON.stringify(el.getBoundingClientRect())
          if (now === last) {
            if (++still >= 10) return resolve()
          } else {
            still = 0
            last = now
          }
          requestAnimationFrame(frame)
        }
        frame()
      }),
  )
  const box = await locator.boundingBox()
  if (!box) throw new Error('element not visible')
  return box
}

/** Scroll position and range of the nearest scrollable element at or above `locator`. */
export function scrollInfo(locator: Locator) {
  return locator.evaluate((el) => {
    let n: Element | null = el
    while (n && n.scrollHeight <= n.clientHeight) n = n.parentElement
    return n ? { top: n.scrollTop, max: n.scrollHeight - n.clientHeight } : null
  })
}
