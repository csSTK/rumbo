/** Display name of a country code in a language; the code itself when the runtime does not know it. */
function countryName(code: string, language: string): string {
  try {
    return new Intl.DisplayNames([language], { type: 'region' }).of(code.toUpperCase()) ?? code
  } catch {
    return code
  }
}

const COUNTRY_ALIASES = ['uk', 'u.k.', 'gb', 'usa', 'u.s.a.', 'us', 'u.s.', 'united states of america']

/** A postcode token as a whole part ("IL 62701", "SW1A 2AA", "1012 AB") or a part that is mostly digits. */
const POSTCODE_ONLY = /^(?:[A-Z]{2}\s+\d{5}(?:-\d{4})?|[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}|[A-Z]\d[A-Z]\s*\d[A-Z]\d|\d{4}\s*[A-Z]{2}|[\d\s-]+)$/i
/** Leading postcode before the city: "1200-205 Lisboa", "1012 AB Amsterdam", "75001 Paris". */
const POSTCODE_PREFIX = /^(?:\d{4}\s*[A-Z]{2}|\d[\d-]*)\s+/i
/** Trailing postcode after the city: "London SW1A 2AA", "Toronto M5V 2T6", "Springfield IL 62701". */
const POSTCODE_SUFFIX = /\s+(?:[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}|[A-Z]\d[A-Z]\s*\d[A-Z]\d|[A-Z]{2}\s+\d{5}(?:-\d{4})?)$/i

/** A street line: ends in a house number ("Rua Garrett 120", "Main St 5a") or starts with one ("12 Main St"). */
function looksLikeStreet(part: string): boolean {
  return /\s\d+[a-z]?(?:[-/]\d+[a-z]?)?$/i.test(part) || /^\d+[a-z]?\s+\D/.test(part) && !POSTCODE_PREFIX.test(part)
}

/**
 * The city to show next to a wishlist place so similar names can be told apart: the locality from
 * the place's free-text address (last part that is not the country, a postcode or a street, with
 * postcodes stripped), else the country name. The address is a provider string, so this is a heuristic.
 */
export function placeCity(name: string, address: string | null | undefined, countryCode: string | undefined, language: string): string | null {
  const country = countryCode && countryCode !== 'ZZ' ? countryName(countryCode, language) : null
  const known = new Set(
    [country, countryCode && countryName(countryCode, 'en'), ...COUNTRY_ALIASES].filter((c): c is string => !!c).map((c) => c.toLowerCase()),
  )
  const parts = (address ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p && !known.has(p.toLowerCase()) && !POSTCODE_ONLY.test(p))
  for (let i = parts.length - 1; i >= 0; i--) {
    const city = parts[i]!.replace(POSTCODE_SUFFIX, '').replace(POSTCODE_PREFIX, '').trim()
    if (!city || /^\d+$/.test(city) || looksLikeStreet(city)) continue
    if (city.toLowerCase() === name.trim().toLowerCase()) continue
    return city
  }
  return country
}
