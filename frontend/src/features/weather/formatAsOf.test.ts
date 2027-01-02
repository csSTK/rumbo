import { describe, expect, it } from 'vitest'
import { formatAsOf } from './api'

describe('formatAsOf', () => {
  it('shows an evening time on the 24-hour clock in English', () => {
    const at = new Date(2026, 10, 10, 21, 41)
    expect(formatAsOf(at.toISOString(), 'en', at)).toBe('21:41')
  })

  it('shows midnight as 00:xx and adds the date for another day', () => {
    const at = new Date(2026, 10, 10, 0, 5)
    expect(formatAsOf(at.toISOString(), 'en', at)).toBe('00:05')
    expect(formatAsOf(at.toISOString(), 'en', new Date(2026, 10, 12))).toMatch(/Nov 10, 00:05/)
  })
})
