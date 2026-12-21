import type { Page } from '@playwright/test'

/** What the layout check looks at. Everything has a default; a spec passes `ignore` only for a documented exception. */
export type LayoutCheckOptions = {
  /** CSS selector of elements (and everything inside them) to skip, e.g. the map canvas. */
  ignore?: string
  /** Pixels of slack for sub-pixel rounding. */
  tolerance?: number
}

/**
 * Finds layout problems in the current document and returns one readable line per problem:
 *  - a button, tab, radio, switch, chip or segmented control whose label (the element itself or a text
 *    descendant) is wider or taller than its box (`scrollWidth > clientWidth` or `scrollHeight > clientHeight`),
 *  - two visible interactive elements in the same row/toolbar whose boxes intersect,
 *  - the page itself scrolling sideways (`documentElement.scrollWidth > innerWidth`).
 *
 * The function runs inside the page, so it must not use anything from this module's scope.
 */
export function findLayoutProblems(options: LayoutCheckOptions = {}): string[] {
  const tolerance = options.tolerance ?? 1
  const ignore = options.ignore
  const problems: string[] = []

  const INTERACTIVE =
    'button, [role="button"], [role="tab"], [role="radio"], [role="switch"], [role="menuitem"], [role="checkbox"], ' +
    'a[class*="button"], [class*="chip"], [class*="segment"]'
  const GROUPS = '[role="toolbar"], [role="tablist"], [role="radiogroup"], [role="group"]'

  const describe = (el: Element) => {
    const label = (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40)
    const cls = typeof el.className === 'string' && el.className ? `.${el.className.trim().split(/\s+/).join('.')}` : ''
    return `${el.tagName.toLowerCase()}${cls} "${label}"`
  }
  const visible = (el: Element) => {
    if (ignore && el.closest(ignore)) return false
    if (el.closest('[aria-hidden="true"], [inert]')) return false
    // Screen-reader text (styles/base.css) is larger than its clipped box on purpose.
    if (el.closest('.visually-hidden')) return false
    if (!(el as HTMLElement).checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0
  }

  const all = [...document.querySelectorAll(INTERACTIVE)].filter(visible)
  // Real controls (button, role) count as one: a chip span inside a button is part of it. A class-matched wrapper that
  // only holds other controls (a chip strip) is a container, not a control.
  const REAL = 'button, [role="button"], [role="tab"], [role="radio"], [role="switch"], [role="menuitem"], [role="checkbox"]'
  const controls = all.filter(
    (el) => !all.some((other) => other !== el && ((other.contains(el) && other.matches(REAL)) || (el.contains(other) && !el.matches(REAL)))),
  )

  for (const el of controls) {
    const boxes: Element[] = [el]
    for (const child of el.querySelectorAll('*')) {
      if (child.children.length === 0 && (child.textContent ?? '').trim() !== '' && visible(child)) boxes.push(child)
    }
    for (const box of boxes) {
      // A row that scrolls on purpose (a chip strip) is meant to be wider than its box; its chips are checked on their own.
      const style = getComputedStyle(box)
      const scrolls = style.overflowX === 'auto' || style.overflowX === 'scroll'
      const over = (box as HTMLElement).scrollWidth - (box as HTMLElement).clientWidth
      const tall = (box as HTMLElement).scrollHeight - (box as HTMLElement).clientHeight
      // Inline boxes report 0 for both; their parent box is checked as part of the control.
      if (!scrolls && over > tolerance) problems.push(`label wider than its box by ${over}px: ${describe(box)}`)
      if (tall > tolerance) problems.push(`label taller than its box by ${tall}px: ${describe(box)}`)
    }
  }

  const rows = new Map<Element, Element[]>()
  for (const el of controls) {
    const key = el.closest(GROUPS) ?? el.parentElement
    if (key) rows.set(key, [...(rows.get(key) ?? []), el])
  }
  for (const members of rows.values()) {
    for (let i = 0; i < members.length; i++) {
      for (let j = i + 1; j < members.length; j++) {
        const a = members[i].getBoundingClientRect()
        const b = members[j].getBoundingClientRect()
        const w = Math.min(a.right, b.right) - Math.max(a.left, b.left)
        const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
        if (w > tolerance && h > tolerance) problems.push(`controls overlap: ${describe(members[i])} and ${describe(members[j])}`)
      }
    }
  }

  const scrollWidth = document.documentElement.scrollWidth
  if (scrollWidth > window.innerWidth) {
    problems.push(`page scrolls sideways: scrollWidth ${scrollWidth} > innerWidth ${window.innerWidth}`)
  }
  return problems
}

/** Runs {@link findLayoutProblems} in `page`. */
export function layoutProblems(page: Page, options: LayoutCheckOptions = {}): Promise<string[]> {
  return page.evaluate(findLayoutProblems, options)
}
