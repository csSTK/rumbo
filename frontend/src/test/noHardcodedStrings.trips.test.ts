import { describe, expect, it } from 'vitest'
import { findHardcodedStrings } from '../../scripts/hardcodedStrings'

describe('no hard-coded user-visible strings in trips and map', () => {
  it('finds none', () => {
    expect(findHardcodedStrings(['src/features/trips', 'src/features/map'], [
        // False positive: the scanner reads the comparison `i > d.own && i <= d.to` in StopRow's drag maths as JSX text.
        /^d\.own && i$/,
      ])).toEqual([])
  })
})
