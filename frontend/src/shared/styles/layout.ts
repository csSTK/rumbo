import { useSyncExternalStore } from 'react'

/**
 * The one place the desktop breakpoint is defined (docs/DESIGN.md, "Desktop layout"). Media queries
 * cannot read custom properties and feature CSS may not contain hardcoded sizes, so components
 * read this query through `useDesktopLayout` and expose it to their CSS as `data-layout`.
 */
export const DESKTOP_QUERY = '(min-width: 1024px)'

function subscribe(onChange: () => void): () => void {
  const query = window.matchMedia?.(DESKTOP_QUERY)
  query?.addEventListener?.('change', onChange)
  return () => query?.removeEventListener?.('change', onChange)
}

function snapshot(): boolean {
  return window.matchMedia?.(DESKTOP_QUERY).matches ?? false
}

/** True from the desktop breakpoint up (side panel); false on phones and tablets. */
export function useDesktopLayout(): boolean {
  return useSyncExternalStore(subscribe, snapshot, () => false)
}
