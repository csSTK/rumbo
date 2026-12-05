import { describe, expect, it } from 'vitest'
import { stopKindFromPlace } from './stopKindFromPlace'

describe('stopKindFromPlace', () => {
  it.each([
    ['museum', 'sight'],
    ['park', 'sight'],
    ['restaurant', 'food'],
    ['cafe', 'food'],
    ['camp_site', 'sleep'],
    ['hotel', 'sleep'],
    ['fuel', 'fuel'],
    ['overnight_parking', 'sleep'],
    ['charging_station', 'charging'],
    ['train_station', 'transport'],
    ['Museum', 'sight'],
    ['Camp Site', 'sleep'],
    ['something_new', 'other'],
    ['', 'other'],
    [null, 'other'],
  ])('maps %s to %s', (category, kind) => {
    expect(stopKindFromPlace({ category })).toBe(kind)
  })
})
