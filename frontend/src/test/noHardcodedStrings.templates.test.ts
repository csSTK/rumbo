import { describe, expect, it } from 'vitest'
import { findHardcodedStrings } from './hardcodedStrings'

describe('no hard-coded user-visible strings', () => {
  it('templates uses the catalogs', () => {
    expect(findHardcodedStrings(['src/features/templates'])).toEqual([])
  })
})
