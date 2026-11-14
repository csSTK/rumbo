import { describe, expect, it } from 'vitest'
import { dayDate } from './storyData'

describe('dayDate', () => {
  it('counts days from the trip start across month ends', () => {
    expect(dayDate('2027-06-29', 0)).toBe('2027-06-29')
    expect(dayDate('2027-06-29', 2)).toBe('2027-07-01')
  })
  it('is null without a start date', () => {
    expect(dayDate(null, 1)).toBeNull()
  })
})
