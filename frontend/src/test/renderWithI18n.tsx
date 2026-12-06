import { render } from '@testing-library/react'
import type { ReactElement } from 'react'
import { i18n, type Language } from '../shared/i18n'

/**
 * `render` with the app's i18n in the given language (en by default). Resolves once the language switch has
 * finished, so always `await` it (a German test would otherwise render, or assert, English strings under load).
 * Reset to en after each test by setup.ts.
 */
export async function renderWithI18n(ui: ReactElement, { language = 'en' }: { language?: Language } = {}) {
  if (i18n.language !== language) await i18n.changeLanguage(language)
  document.documentElement.lang = language
  return render(ui)
}
