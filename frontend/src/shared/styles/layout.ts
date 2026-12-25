import { useSyncExternalStore } from 'react'

/**
 * The one place the layout breakpoints are defined (docs/DESIGN.md, "Desktop layout"). Media queries
 * cannot read custom properties and feature CSS may not contain hardcoded sizes, so components
 * read these queries through the hooks below and expose them to their CSS as data attributes.
 */
export const DESKTOP_QUERY = '(min-width: 1024px)'

/**
 * Home screen where Settings, Sign out and the bell no longer fit one row (a 320 px phone with a long
 * label, or large text). In rem, so it follows the browser's default text size: a 200% text setting on
 * a 390 px phone matches, a font-size set on the root element does not.
 */
export const STACKED_HEADER_QUERY = '(max-width: 21.5rem)'

function mediaQueryStore(query: string) {
  return {
    subscribe(onChange: () => void): () => void {
      const list = window.matchMedia?.(query)
      list?.addEventListener?.('change', onChange)
      return () => list?.removeEventListener?.('change', onChange)
    },
    snapshot(): boolean {
      return window.matchMedia?.(query).matches ?? false
    },
  }
}

const desktop = mediaQueryStore(DESKTOP_QUERY)
const stackedHeader = mediaQueryStore(STACKED_HEADER_QUERY)

/** True from the desktop breakpoint up (side panel); false on phones and tablets. */
export function useDesktopLayout(): boolean {
  return useSyncExternalStore(desktop.subscribe, desktop.snapshot, () => false)
}

/** True where the home screen's top controls take two rows (`.trips[data-header='stacked']`). */
export function useStackedHeader(): boolean {
  return useSyncExternalStore(stackedHeader.subscribe, stackedHeader.snapshot, () => false)
}
