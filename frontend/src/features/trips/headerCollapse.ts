import { useState } from 'react'

const KEY = 'rumbo:trip-header-collapsed'

/** Remembered collapse state of the phone trip header (one choice for every trip); anything but the stored '1' reads as expanded. */
export function readHeaderCollapsed(): boolean {
  try {
    return localStorage.getItem(KEY) === '1'
  } catch {
    return false
  }
}

export function writeHeaderCollapsed(collapsed: boolean): void {
  try {
    if (collapsed) localStorage.setItem(KEY, '1')
    else localStorage.removeItem(KEY)
  } catch {
    // storage unavailable: the choice just lasts for this screen
  }
}

/** The global trip header collapse choice, remembered in localStorage. */
export function useHeaderCollapsed(): [boolean, (collapsed: boolean) => void] {
  const [collapsed, setCollapsed] = useState(readHeaderCollapsed)
  return [collapsed, (value) => { setCollapsed(value); writeHeaderCollapsed(value) }]
}
