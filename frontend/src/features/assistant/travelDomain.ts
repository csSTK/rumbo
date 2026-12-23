/**
 * Booking sites whose domain is known to be theirs. A home-made public suffix guess would be wrong somewhere,
 * so any domain not listed here (or below one listed here) is shown.
 */
const KNOWN_DOMAINS = [
  'agoda.com',
  'airbnb.com',
  'booking.com',
  'expedia.com',
  'flixbus.com',
  'hostelworld.com',
  'hotels.com',
  'kayak.com',
  'omio.com',
  'rome2rio.com',
  'skyscanner.net',
  'trip.com',
  'trip.com.hk',
]

/**
 * True when a result's domain only repeats its provider name, so the domain line adds nothing:
 * Booking.com ~ booking.com, Trip.com ~ uk.trip.com / www.trip.com / trip.com.hk. The provider and the URL
 * come from web pages and the domain line is the user's only sign of where a card leads, so it is hidden only
 * for a known domain of that provider. `domain` is a URL host: a port or trailing dot never matches.
 */
export function domainMatchesProvider(provider: string | null, domain: string | null): boolean {
  if (!provider || !domain) return false
  const name = provider.toLowerCase().replace(/\s+/g, '').replace(/\.com$/, '')
  const host = domain.toLowerCase()
  return KNOWN_DOMAINS.some(
    (known) => (host === known || host.endsWith(`.${known}`)) && name === known.split('.')[0],
  )
}
