import { describe, expect, it } from 'vitest'
import { findHardcodedStrings } from '../../scripts/hardcodedStrings'

describe('no hard-coded user-visible strings', () => {
  it('budget, bookings and documents use the catalogs', () => {
    expect(findHardcodedStrings(['src/features/budget', 'src/features/bookings', 'src/features/documents'])).toEqual([])
  })
})
