// Price level per country from the bundled World Bank data (priceLevels.json, same file as the backend
// planner/price_levels.json; refreshed by backend/scripts/refresh_price_levels.py). Tier 1 (cheapest) .. 4
// (most expensive) by quartile of the PPP price level ratio. Pure and offline.
import data from './priceLevels.json'

export type PriceTier = 1 | 2 | 3 | 4

export interface Quartiles {
  q1: number
  q2: number
  q3: number
}

interface CountryEntry {
  ratio: number
  year: number
  tier: number
}

const countries = data.countries as Record<string, CountryEntry>

// Same rule as the refresh script: a ratio on a cut point belongs to the lower tier.
export function tierOfRatio(ratio: number, quartiles: Quartiles): PriceTier {
  if (ratio <= quartiles.q1) return 1
  if (ratio <= quartiles.q2) return 2
  if (ratio <= quartiles.q3) return 3
  return 4
}

function entryFor(code: string | null | undefined): CountryEntry | null {
  if (!code) return null
  const key = code.trim().toUpperCase()
  return Object.hasOwn(countries, key) ? countries[key] : null
}

// Tier of an ISO 3166-1 alpha-2 country code, or null when the country is unknown (ZZ, '' and missing codes too).
export function priceTier(code: string | null | undefined): PriceTier | null {
  const entry = entryFor(code)
  return entry ? (entry.tier as PriceTier) : null
}

// One euro sign per tier; null without a tier.
export function tierSymbol(tier: number | null): string | null {
  if (tier === null || !Number.isInteger(tier) || tier < 1 || tier > 4) return null
  return '€'.repeat(tier)
}

// Price level of the stay country relative to the home country, as a rounded integer percentage
// (100 = same level). Null when either country has no price data.
export function percentOfHome(
  stayCode: string | null | undefined,
  homeCode: string | null | undefined,
): number | null {
  const stay = entryFor(stayCode)
  const home = entryFor(homeCode)
  if (!stay || !home || home.ratio <= 0) return null
  return Math.round((stay.ratio / home.ratio) * 100)
}

export interface PriceDataInfo {
  years: { from: number; to: number } | null
  attribution: string
  sourceUrl: string
  /** World Bank indicator code of the data. */
  indicator: string
}

// Attribution and source link for the bundled data, with the year range it covers.
export function priceDataInfo(): PriceDataInfo {
  const years = Object.values(countries).map((entry) => entry.year)
  return {
    years: years.length ? { from: Math.min(...years), to: Math.max(...years) } : null,
    attribution: data.attribution,
    sourceUrl: data.source_url,
    indicator: data.indicator,
  }
}
