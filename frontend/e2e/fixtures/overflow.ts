import type { Page } from '@playwright/test'
import { expect } from '@playwright/test'

/** Deliberate one-row sideways scrollers in the product CSS (chip rows with `overflow-x: auto`); add a new one here. */
export const SIDEWAYS_SCROLLERS = ['.checklist__chips', '.poi-search__chips', '[data-sideways-scroll]']

/**
 * Horizontal clipping inside open `.glass-sheet`s. The sheet itself is `overflow: hidden`, so the
 * document's scrollWidth never shows content cut off inside it: every element in a visible sheet
 * (the sheet, its scroll containers and all descendants) must have scrollWidth <= clientWidth + 1.
 * Not errors: the listed chip rows (`SIDEWAYS_SCROLLERS`; computed overflow-x cannot tell them apart, since `overflow-y: auto` alone makes overflow-x auto too),
 * visually hidden screen-reader text (boxes of 4px or less), single-line `text-overflow: ellipsis` truncation (deliberate, the text is cut with a marker), and
 * vertical scrolling (only the horizontal axis is measured). Returns one description per clipped element.
 */
export async function sheetClipping(page: Page): Promise<string[]> {
  return page.evaluate((sidewaysScrollers) => {
    const out: string[] = []
    const describe = (el: Element) =>
      `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? `.${el.className.trim().split(/\s+/).join('.')}` : ''}`
    for (const sheet of document.querySelectorAll('.glass-sheet')) {
      const box = sheet.getBoundingClientRect()
      if (box.width === 0 || box.height === 0) continue
      for (const el of [sheet, ...sheet.querySelectorAll('*')]) {
        // Inline boxes have no client box; visually hidden text (sr-only, a few px wide) is not layout.
        if (el.clientWidth <= 4) continue
        const style = getComputedStyle(el)
        if (style.display === 'none' || style.visibility === 'hidden') continue
        if (el.matches(sidewaysScrollers)) continue
        if (style.textOverflow === 'ellipsis') continue
        if (el.scrollWidth > el.clientWidth + 1) {
          out.push(`${describe(el)} clips ${el.scrollWidth}px into ${el.clientWidth}px`)
        }
      }
    }
    return out
  }, SIDEWAYS_SCROLLERS.join(','))
}

/** Fails when any open sheet clips content horizontally (see `sheetClipping`). */
export async function expectNoSheetClipping(page: Page) {
  expect(await sheetClipping(page)).toEqual([])
}
