import { describe, expect, it } from 'vitest'
import { findHardcodedStrings } from './hardcodedStrings'

describe('no hard-coded user-visible strings', () => {
  it('assistant uses the catalogs', () => {
    expect(findHardcodedStrings(['src/features/assistant'])).toEqual([])
  })
})
