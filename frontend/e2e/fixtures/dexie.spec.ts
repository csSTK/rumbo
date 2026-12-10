import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { OFFLINE_DB_NAME } from './dexie'

// Pure fixture test (no page): the Playwright runner cannot import the app's Dexie module, so the
// name the helper mirrors is read from its source and must match the constructor default.

test('the offline DB name in the helper matches the default name of RumboDb', () => {
  const source = readFileSync(
    fileURLToPath(new URL('../../src/shared/offline/db.ts', import.meta.url)),
    'utf8',
  )
  const match = /constructor\(name = '([^']+)'\)/.exec(source)
  expect(match?.[1]).toBe(OFFLINE_DB_NAME)
})
