import { describe, expect, it } from 'vitest'
import data from './priceLevels.json'
import { percentOfHome, priceDataInfo, priceTier, tierOfRatio, tierSymbol } from './priceLevel'

const countries = data.countries as Record<string, { ratio: number; year: number; tier: number }>
const { q1, q2, q3 } = data.quartiles

// Quartile cut points recomputed with the exclusive method (Python's statistics.quantiles default), so the
// check does not reuse the refresh script's numbers.
function exclusiveQuartiles(values: number[]): number[] {
  const sorted = [...values].sort((a, b) => a - b)
  const n = 4
  const m = sorted.length + 1
  const cuts: number[] = []
  for (let i = 1; i < n; i++) {
    const j = Math.floor((i * m) / n)
    const delta = i * m - j * n
    cuts.push((sorted[j - 1] * (n - delta) + sorted[j] * delta) / n)
  }
  return cuts
}

describe('priceTier', () => {
  it('returns null for unknown, empty, ZZ and missing codes, never a symbol', () => {
    expect(priceTier('ZZ')).toBeNull()
    expect(priceTier('')).toBeNull()
    expect(priceTier(null)).toBeNull()
    expect(priceTier(undefined)).toBeNull()
    expect(priceTier('XX')).toBeNull()
  })

  it('normalizes case and surrounding spaces like the backend lookup', () => {
    expect(priceTier(' es ')).toBe(priceTier('ES'))
    expect(priceTier('de')).toBe(priceTier('DE'))
  })

  it('matches the stored tier of every bundled country', () => {
    for (const [code, entry] of Object.entries(countries)) {
      expect(priceTier(code), code).toBe(entry.tier)
    }
  })

  it('recomputes every tier from the bundled ratios and quartiles', () => {
    const ratios = Object.values(countries).map((c) => c.ratio)
    const [r1, r2, r3] = exclusiveQuartiles(ratios)
    expect(q1).toBeCloseTo(r1, 12)
    expect(q2).toBeCloseTo(r2, 12)
    expect(q3).toBeCloseTo(r3, 12)
    for (const [code, entry] of Object.entries(countries)) {
      const expected = 1 + [r1, r2, r3].filter((cut) => entry.ratio > cut).length
      expect(priceTier(code), code).toBe(expected)
    }
  })

  it('puts a ratio exactly on a cut point into the lower tier', () => {
    const quartiles = { q1: 0.4, q2: 0.6, q3: 0.8 }
    expect(tierOfRatio(0.2, quartiles)).toBe(1)
    expect(tierOfRatio(0.4, quartiles)).toBe(1)
    expect(tierOfRatio(0.4000001, quartiles)).toBe(2)
    expect(tierOfRatio(0.6, quartiles)).toBe(2)
    expect(tierOfRatio(0.8, quartiles)).toBe(3)
    expect(tierOfRatio(0.8000001, quartiles)).toBe(4)
  })
})

describe('tierSymbol', () => {
  it('maps tiers 1..4 to one to four euro signs', () => {
    expect(tierSymbol(1)).toBe('€')
    expect(tierSymbol(2)).toBe('€€')
    expect(tierSymbol(3)).toBe('€€€')
    expect(tierSymbol(4)).toBe('€€€€')
  })

  it('returns null without a tier', () => {
    expect(tierSymbol(null)).toBeNull()
    expect(tierSymbol(0)).toBeNull()
    expect(tierSymbol(5)).toBeNull()
  })
})

describe('percentOfHome', () => {
  const ratio = (code: string) => countries[code].ratio

  it('is the stay ratio over the home ratio as a rounded integer percentage', () => {
    const value = percentOfHome('ES', 'DE')
    expect(value).toBe(Math.round((ratio('ES') / ratio('DE')) * 100))
    expect(Number.isInteger(value)).toBe(true)
  })

  it('is 100 for the same country', () => {
    expect(percentOfHome('AT', 'AT')).toBe(100)
  })

  it('returns null when either country is unknown or missing', () => {
    expect(percentOfHome('ZZ', 'DE')).toBeNull()
    expect(percentOfHome('ES', 'ZZ')).toBeNull()
    expect(percentOfHome(null, 'DE')).toBeNull()
    expect(percentOfHome('ES', null)).toBeNull()
    expect(percentOfHome('', '')).toBeNull()
  })
})

describe('priceDataInfo', () => {
  it('gives the attribution, source link and the year range of the bundled data', () => {
    const years = Object.values(countries).map((c) => c.year)
    const info = priceDataInfo()
    expect(info.attribution).toBe(data.attribution)
    expect(info.sourceUrl).toBe(data.source_url)
    expect(info.indicator).toBe(data.indicator)
    expect(info.years).toEqual({ from: Math.min(...years), to: Math.max(...years) })
  })
})
