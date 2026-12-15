import { describe, expect, it } from 'vitest'
import { findHardcodedStrings } from '../../scripts/hardcodedStrings'

describe('no hard-coded user-visible strings in trips and map', () => {
  it('finds none', () => {
    expect(findHardcodedStrings(['src/features/trips', 'src/features/map'], [
        // False positive: the scanner reads the comparison `i > d.own && i <= d.to` in StopRow's drag maths as JSX text.
        /^d\.own && i$/,
        // RangeError guards in trips/local.ts. Never shown: the callers (CreateTripSheet, useDayEdits) catch and show
        // their own translated failure line, and the stay forms validate the nights first.
        'A stay needs 1 to {} nights.',
        'The day to insert after is not a day of the trip.',
        // Errors of the offline tile download. Never shown: OfflineMapControl catches them and shows a translated 'failed' phase.
        'Map style unavailable ({})',
        'Tile download failed ({})',
      ])).toEqual([])
  })
})
