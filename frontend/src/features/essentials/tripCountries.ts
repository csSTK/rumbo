// The one shared resolver of a trip's countries: a day's country is its stay place's country, else the
// country of its last stop's place; the trip's countries are the distinct ones in trip order. Works on the
// local store rows (Dexie) and the API types alike, so it works offline.

export interface CountryPlace {
  id: string
  country_code?: string | null
}

export interface CountryDay {
  id: string
  position?: number
  stay_id?: string | null
}

export interface CountryStay {
  id: string
  place_id: string
  position?: number
}

export interface CountryStop {
  day_id: string
  place_id: string
  position?: number
}

export type PlaceLookup = ReadonlyMap<string, CountryPlace> | readonly CountryPlace[]

function lookup(places: PlaceLookup): ReadonlyMap<string, CountryPlace> {
  return places instanceof Map ? places : new Map((places as readonly CountryPlace[]).map((p) => [p.id, p]))
}

/** The upper-case country code of a place, or null when it is missing, empty or the unknown marker 'ZZ'. */
function codeOf(place: { country_code?: string | null } | undefined): string | null {
  const code = place?.country_code?.trim().toUpperCase()
  return code && code !== 'ZZ' ? code : null
}

const byPosition = <T extends { position?: number }>(items: readonly T[]): T[] =>
  [...items].sort((a, b) => (a.position ?? 0) - (b.position ?? 0))

/** A day's country: its stay's place, else the place of its last stop; null when neither is known. */
export function dayCountry(
  day: CountryDay,
  stays: readonly CountryStay[],
  stops: readonly CountryStop[],
  places: PlaceLookup,
): string | null {
  const map = lookup(places)
  const stay = day.stay_id ? stays.find((s) => s.id === day.stay_id) : undefined
  const fromStay = stay ? codeOf(map.get(stay.place_id)) : null
  if (fromStay) return fromStay
  const own = byPosition(stops.filter((s) => s.day_id === day.id))
  // The last stop with a known country, so a trailing stop without one doesn't hide the day's country.
  for (let i = own.length - 1; i >= 0; i--) {
    const code = codeOf(map.get(own[i].place_id))
    if (code) return code
  }
  return null
}

/** The country of a stay's place (upper case), or null when missing, empty, malformed or 'ZZ'; the one rule shared with dayCountry. */
export function stayCountry(place: { country_code?: string | null } | null | undefined): string | null {
  return codeOf(place ?? undefined)
}

/** The distinct countries of a trip in trip order: each day's country (stay, else last stop), then stays that have no days yet. */
export function tripCountries(
  days: readonly CountryDay[],
  stays: readonly CountryStay[],
  stops: readonly CountryStop[],
  places: PlaceLookup,
): string[] {
  const map = lookup(places)
  const result = new Set<string>()
  for (const d of byPosition(days)) {
    const code = dayCountry(d, stays, stops, map)
    if (code) result.add(code)
  }
  const used = new Set(days.map((d) => d.stay_id).filter(Boolean))
  for (const s of byPosition(stays)) {
    if (used.has(s.id)) continue
    const code = codeOf(map.get(s.place_id))
    if (code) result.add(code)
  }
  return [...result]
}
