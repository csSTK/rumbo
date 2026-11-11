import 'fake-indexeddb/auto'
import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { afterEach } from 'vitest'
import { i18n } from '../shared/i18n'
import { installMissingKeyGuard } from './missingKeyGuard'

installMissingKeyGuard(i18n)

afterEach(async () => {
  cleanup()
  // Every test starts in English (the global instance is shared across a test file).
  if (i18n.language !== 'en') await i18n.changeLanguage('en')
  if (typeof document !== 'undefined') document.documentElement.lang = 'en'
})
