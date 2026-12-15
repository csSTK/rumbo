import { describe, expect, it } from 'vitest'
import { mondayOf } from './format'

describe('mondayOf', () => {
  it('returns the Monday of the week of a date', () => {
    expect(mondayOf('2026-12-14')).toBe('2026-12-14')
    expect(mondayOf('2026-12-20')).toBe('2026-12-14')
    expect(mondayOf('2026-12-16')).toBe('2026-12-14')
    expect(mondayOf('2027-01-01')).toBe('2026-12-28')
  })
})
