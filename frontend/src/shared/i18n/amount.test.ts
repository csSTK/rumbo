import { describe, expect, it } from 'vitest'
import { amountProblem, decimalSeparator, parseAmount, parseAmountMinor } from './amount'

describe('parseAmount', () => {
  it('reads one comma before three digits as thousands in English', () => {
    expect(parseAmount('1,500', 'en', { decimals: 2 })).toBe('1500')
    expect(parseAmountMinor('1,500', 'en', 2)).toBe(150000)
    expect(parseAmountMinor('1,500', 'en', 0)).toBe(1500)
  })
  it('reads one dot before three digits as thousands in German and Spanish', () => {
    expect(parseAmountMinor('1.250', 'de', 2)).toBe(125000)
    expect(parseAmountMinor('1.250', 'es', 2)).toBe(125000)
    expect(parseAmountMinor('15.000', 'de', 0)).toBe(15000)
  })
  it('reads a (narrow) no-break space as the French group separator', () => {
    expect(parseAmountMinor('1 500', 'fr', 2)).toBe(150000)
    expect(parseAmountMinor('1\u202f500,50', 'fr', 2)).toBe(150050)
    expect(parseAmountMinor('1\u00a0500', 'fr', 2)).toBe(150000)
  })
  it('keeps 12,50 and 12.50 working in every language', () => {
    for (const lang of ['en', 'de', 'es', 'fr'] as const) {
      expect(parseAmountMinor('12,50', lang, 2)).toBe(1250)
      expect(parseAmountMinor('12.50', lang, 2)).toBe(1250)
    }
  })
  it('reads the last separator as decimal when both appear', () => {
    expect(parseAmountMinor('1,500.00', 'en', 2)).toBe(150000)
    expect(parseAmountMinor('1.250,00', 'de', 2)).toBe(125000)
    expect(parseAmountMinor('1.250,00', 'en', 2)).toBe(125000)
    expect(parseAmountMinor('1,250.5', 'de', 2)).toBe(125050)
    expect(parseAmountMinor('1.234.567,8', 'de', 2)).toBe(123456780)
  })
  it('treats the other separator before three digits as a decimal', () => {
    expect(parseAmountMinor('1.234', 'en', 3)).toBe(1234)
    expect(parseAmountMinor('1,234', 'de', 3)).toBe(1234)
    expect(parseAmountMinor('0.500', 'de', 2)).toBe(50)
  })
  it('rejects more decimals than the currency allows instead of rounding', () => {
    expect(parseAmountMinor('1.234', 'en', 2)).toBeNull()
    expect(parseAmountMinor('12,345', 'en', 2)).toBe(1234500)
    expect(parseAmountMinor('5.5', 'en', 0)).toBeNull()
    expect(parseAmountMinor('12.500', 'en', 2)).toBe(1250)
  })
  it('rejects malformed input', () => {
    for (const bad of ['', 'abc', '-5', '12.', '.5', '1,5,5', '1.2.3', '1,50.0,0', '12 34', '1,5000.00']) {
      expect(parseAmount(bad, 'en', { decimals: 2 })).toBeNull()
    }
  })
  it('keeps 1,799 and 1.799 decimals for the fuel price (no thousands rule)', () => {
    expect(parseAmount('1,799', 'en', { thousands: false })).toBe('1.799')
    expect(parseAmount('1.799', 'de', { thousands: false })).toBe('1.799')
    expect(parseAmount('1,650', 'de', { thousands: false })).toBe('1.650')
    expect(parseAmount('1,500.5', 'en', { thousands: false })).toBeNull()
  })
  it('round-trips a prefilled value with the language decimal separator', () => {
    expect(decimalSeparator('en')).toBe('.')
    expect(decimalSeparator('de')).toBe(',')
    expect(parseAmountMinor('1.234', 'en', 3)).toBe(1234)
    expect(parseAmountMinor('1,234', 'de', 3)).toBe(1234)
  })
})

describe('amountProblem', () => {
  it('tells too many decimals from a non-number', () => {
    expect(amountProblem('12.345', 'en', 2)).toBe('decimals')
    expect(amountProblem('abc', 'en', 2)).toBe('invalid')
    expect(amountProblem('1,5,5', 'en', 2)).toBe('invalid')
  })
})
