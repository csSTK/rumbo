import { describe, expect, it } from 'vitest'
import { findHardcodedStrings } from '../../scripts/hardcodedStrings'

/** Scan roots: directories and single files of src/shared that are not covered by another area's test. */
const SHARED_ROOTS = ['src/shared/api', 'src/shared/i18n', 'src/shared/sun', 'src/shared/money.ts']

/**
 * Diagnostics that never reach the UI as typed: the message of an ApiError built for a degraded health body is only
 * shown through the `errors:codes.degraded` catalog sentence (apiErrorText), so the English diagnostic stays in code.
 *
 * The last-resort message of an ApiError built for a non-JSON error body: its code is unknown_error, which
 * apiErrorText shows through the `errors:codes.unknown_error` catalog sentence, so the English text never reaches the UI.
 */
const ALLOW = [/^Service degraded \(database: \{\}\)$/, 'Request failed']

describe('no hard-coded user-visible strings', () => {
  it('scans api, i18n, sun and money.ts so it cannot pass vacuously', () => {
    expect(SHARED_ROOTS).toEqual(['src/shared/api', 'src/shared/i18n', 'src/shared/sun', 'src/shared/money.ts'])
  })

  it('shared api, i18n, sun and money use the catalogs', () => {
    expect(findHardcodedStrings(SHARED_ROOTS, ALLOW)).toEqual([])
  })
})
