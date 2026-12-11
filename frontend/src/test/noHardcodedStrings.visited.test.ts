import { describe, expect, it } from 'vitest'
import { findHardcodedStrings } from '../../scripts/hardcodedStrings'

describe('no hard-coded user-visible strings', () => {
  it('visited uses the catalogs', () => {
    expect(findHardcodedStrings(['src/features/visited'])).toEqual([])
  })
})
