export type Theme = 'system' | 'light' | 'dark'

const STORAGE_KEY = 'rumbo.theme'

export function isTheme(value: unknown): value is Theme {
  return value === 'system' || value === 'light' || value === 'dark'
}

/**
 * Apply a theme: light/dark set data-theme on <html> (driving tokens.css), system removes it so
 * prefers-color-scheme decides. The choice is remembered locally so the next start has no flash
 * and works offline.
 */
export function applyTheme(theme: Theme): void {
  const root = document.documentElement
  if (theme === 'system') root.removeAttribute('data-theme')
  else root.dataset.theme = theme
  try {
    localStorage.setItem(STORAGE_KEY, theme)
  } catch {
    // storage unavailable: the theme still applies for this session
  }
}

/** Re-apply the last theme on startup, before the first render. */
export function initTheme(): void {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (isTheme(stored)) applyTheme(stored)
  } catch {
    // ignore
  }
}
