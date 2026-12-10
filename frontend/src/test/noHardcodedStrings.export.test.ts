import { describe, expect, it } from 'vitest'
import { findHardcodedStrings } from '../../scripts/hardcodedStrings'

describe('no hard-coded strings (export)', () => {
  it('finds none', () => {
    expect(findHardcodedStrings(['src/features/export'])).toEqual([])
  })
})
