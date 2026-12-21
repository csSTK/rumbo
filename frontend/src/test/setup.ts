import 'fake-indexeddb/auto'
import '@testing-library/jest-dom/vitest'
import { onlineManager } from '@tanstack/react-query'
import { cleanup } from '@testing-library/react'
import { afterEach } from 'vitest'
import { i18n } from '../shared/i18n'
import { installMissingKeyGuard } from './missingKeyGuard'

installMissingKeyGuard(i18n)

// jsdom 31.2+ ships window.matchMedia and evaluates it against its 1024 px wide window, so the
// layout hooks would report the desktop layout. The suite is written for jsdom without it (phone).
// Remove it so a test that wants a media query stubs it itself (vi.stubGlobal, undone by
// vi.unstubAllGlobals).
if (typeof window !== 'undefined') delete (window as { matchMedia?: unknown }).matchMedia

afterEach(async () => {
  cleanup()
  // Offline tests set React Query's onlineManager and stub navigator.onLine (spyOn or defineProperty).
  // Undo both, or later tests in the same file start offline.
  onlineManager.setOnline(true)
  // Dropping the own property makes the browser default (online) apply again.
  delete (navigator as { onLine?: boolean }).onLine
  // Every test starts in English (the global instance is shared across a test file).
  if (i18n.language !== 'en') await i18n.changeLanguage('en')
  if (typeof document !== 'undefined') document.documentElement.lang = 'en'
})
