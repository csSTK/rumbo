import type { Locator } from '@playwright/test'

/**
 * Every element from `content` up to `rootSelector` (default: the page) that scrolls vertically
 * (overflow-y auto or scroll), nearest first, with whether it overflows.
 */
export function scrollContainers(content: Locator, rootSelector?: string) {
  return content.evaluate((start, rootSel) => {
    const root = rootSel ? document.querySelector(rootSel) : document.body
    if (!root) throw new Error('root missing')
    const found: { cls: string; overflows: boolean }[] = []
    for (let el: Element | null = start; el && el !== document.body; el = el.parentElement) {
      const y = getComputedStyle(el).overflowY
      if (y === 'auto' || y === 'scroll') found.push({ cls: el.className.toString(), overflows: el.scrollHeight > el.clientHeight })
      if (el === root) break
    }
    return found
  }, rootSelector)
}
