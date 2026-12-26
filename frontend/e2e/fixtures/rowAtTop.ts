import type { Locator } from '@playwright/test'

/**
 * Distance in px from the top edge of `row`'s nearest vertical scroll container to the row's top
 * (0 = flush at the top edge), plus the scroller's class for the failure message.
 */
export function rowOffsetInScroller(row: Locator) {
  return row.evaluate((el) => {
    let sc: Element | null = el.parentElement
    for (; sc && sc !== document.body; sc = sc.parentElement) {
      const y = getComputedStyle(sc).overflowY
      if (y === 'auto' || y === 'scroll') break
    }
    if (!sc) throw new Error('no scroll container')
    return { offset: el.getBoundingClientRect().top - sc.getBoundingClientRect().top, scroller: sc.className.toString() }
  })
}
