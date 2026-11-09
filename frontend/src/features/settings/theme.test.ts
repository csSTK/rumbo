import { afterEach, describe, expect, it } from 'vitest'
import { applyTheme, initTheme } from './theme'

afterEach(() => {
  document.documentElement.removeAttribute('data-theme')
  localStorage.clear()
})

describe('theme', () => {
  it('sets data-theme on <html> for light and dark', () => {
    applyTheme('dark')
    expect(document.documentElement.dataset.theme).toBe('dark')
    applyTheme('light')
    expect(document.documentElement.dataset.theme).toBe('light')
  })

  it('removes data-theme for system so prefers-color-scheme decides', () => {
    applyTheme('dark')
    applyTheme('system')
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false)
  })

  it('restores the last applied theme on startup', () => {
    applyTheme('dark')
    document.documentElement.removeAttribute('data-theme')
    initTheme()
    expect(document.documentElement.dataset.theme).toBe('dark')
  })

  it('ignores a corrupt stored value', () => {
    localStorage.setItem('rumbo.theme', 'neon')
    initTheme()
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false)
  })
})
