import { describe, expect, it } from 'vitest'
import { canConvert, RATE_CURRENCIES } from './rateCurrencies'

describe('canConvert', () => {
  it('always allows the same currency, with or without an ECB rate', () => {
    expect(canConvert('VND', 'VND')).toBe(true)
    expect(canConvert('rsd', 'RSD')).toBe(true)
    expect(canConvert('ARS', 'ARS')).toBe(true)
  })

  it('needs an ECB rate on both sides between different currencies', () => {
    expect(canConvert('USD', 'EUR')).toBe(true)
    expect(canConvert('JPY', 'GBP')).toBe(true)
    expect(canConvert('VND', 'EUR')).toBe(false)
    expect(canConvert('EUR', 'VND')).toBe(false)
    expect(canConvert('XYZ', 'EUR')).toBe(false)
  })

  it('does not offer the withdrawn BGN', () => {
    expect(RATE_CURRENCIES).not.toContain('BGN')
    expect(RATE_CURRENCIES).toContain('EUR')
  })
})
