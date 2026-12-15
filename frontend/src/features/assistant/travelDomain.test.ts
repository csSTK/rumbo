import { describe, expect, it } from 'vitest'
import { domainMatchesProvider } from './travelDomain'

describe('domainMatchesProvider', () => {
  it.each([
    ['Booking.com', 'booking.com'],
    ['Trip.com', 'uk.trip.com'],
    ['Trip.com', 'www.trip.com'],
    ['Trip.com', 'trip.com.hk'],
    ['booking', 'de.booking.com'],
  ])('hides the domain of %s for %s', (provider, domain) => {
    expect(domainMatchesProvider(provider, domain)).toBe(true)
  })

  it.each([
    ['Booking.com', 'agoda.com'],
    ['TAP Air Portugal', 'flytap.com'],
    ['Booking.com', 'com'],
    ['', 'booking.com'],
  ])('shows the domain of %s for %s', (provider, domain) => {
    expect(domainMatchesProvider(provider, domain)).toBe(false)
  })
})
