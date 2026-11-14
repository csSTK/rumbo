import { describe, expect, it } from 'vitest'
import { findHardcodedStrings } from './hardcodedStrings'

describe('no hard-coded user-visible strings', () => {
  it('journal uses the catalogs', () => {
    expect(findHardcodedStrings(['src/features/journal'])).toEqual([])
  })
})
