/** Provider names are compared lowercase without spaces; a trailing TLD ("Trip.com") is ignored. */
function normalizeProvider(provider: string): string {
  return provider.toLowerCase().replace(/\s+/g, '').replace(/\.[a-z]{2,3}$/, '')
}

/**
 * True when a result's domain only repeats its provider name, so the domain line adds nothing:
 * Booking.com ~ booking.com, Trip.com ~ uk.trip.com / www.trip.com / trip.com.hk. Locale subdomains and
 * the TLD do not count; the registrable label must equal the provider name.
 */
export function domainMatchesProvider(provider: string | null, domain: string | null): boolean {
  if (!provider || !domain) return false
  const name = normalizeProvider(provider)
  if (!name) return false
  const labels = domain.toLowerCase().split('.')
  // The last label is the TLD; the rest may hold a locale prefix (uk.), the name and a second-level TLD (com.hk).
  return labels.slice(0, -1).some((label) => label === name)
}
