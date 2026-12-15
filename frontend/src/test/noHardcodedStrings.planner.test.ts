import { expect, it } from 'vitest'
import { findHardcodedStrings } from '../../scripts/hardcodedStrings'

it('has no hard-coded user-visible strings in planner, assistant, hints, polls, sharing, pois, tolls, weather', () => {
  expect(
    findHardcodedStrings([
      'src/features/planner',
      'src/features/assistant',
      'src/features/hints',
      'src/features/polls',
      'src/features/sharing',
      'src/features/pois',
      'src/features/tolls',
      'src/features/weather',
    ]),
  ).toEqual([])
})
