import { describe, expect, it } from 'vitest'
import { findHardcodedStrings } from '../../scripts/hardcodedStrings'

describe('no hard-coded strings (plan)', () => {
  it('finds none', () => {
    expect(findHardcodedStrings(['src/features/trips/plan'])).toEqual([])
  })
})
