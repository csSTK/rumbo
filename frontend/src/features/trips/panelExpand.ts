import { useState } from 'react'

const KEY = 'rumbo:trip-panel-expanded'

/** Remembered width of the desktop plan panel (one choice per device); anything but the stored '1' reads as compact. */
export function readPanelExpanded(): boolean {
  try {
    return localStorage.getItem(KEY) === '1'
  } catch {
    return false
  }
}

export function writePanelExpanded(expanded: boolean): void {
  try {
    if (expanded) localStorage.setItem(KEY, '1')
    else localStorage.removeItem(KEY)
  } catch {
    // storage unavailable: the choice just lasts for this screen
  }
}

/** The desktop panel's expanded (two columns) or compact (list only) choice, remembered in localStorage. */
export function usePanelExpanded(): [boolean, (expanded: boolean) => void] {
  const [expanded, setExpanded] = useState(readPanelExpanded)
  return [expanded, (value) => { setExpanded(value); writePanelExpanded(value) }]
}
