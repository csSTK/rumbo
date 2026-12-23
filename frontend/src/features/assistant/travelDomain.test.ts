import { describe, expect, it } from 'vitest'
import { domainMatchesProvider } from './travelDomain'

describe('domainMatchesProvider', () => {
  it.each([
    ['Booking.com', 'booking.com'],
    ['Trip.com', 'uk.trip.com'],
    ['Trip.com', 'www.trip.com'],
    ['Trip.com', 'trip.com.hk'],
    ['booking', 'de.booking.com'],
    ['BOOKING.COM', 'WWW.Booking.COM'],
  ])('hides the domain of %s for %s', (provider, domain) => {
    expect(domainMatchesProvider(provider, domain)).toBe(true)
  })

  it.each([
    ['Booking.com', 'agoda.com'],
    ['TAP Air Portugal', 'flytap.com'],
    ['Booking.com', 'com'],
    ['', 'booking.com'],
    ['Booking.com', 'booking.evil.com'],
    ['Booking.com', 'booking.secure-pay.example'],
    ['Trip.com', 'trip.com.evil.com'],
    ['Booking.com', 'booking.com.evil.example'],
    ['Booking.com', 'evilbooking.com'],
    ['Booking.com', 'secure-booking.com'],
    ['Booking.com', 'booking.co'],
    ['Booking.com', 'xn--bking-juaa.com'],
    ['Booking.com', 'booking.com.'],
    ['Booking.com', 'booking.com:8443'],
    ['Booking.com', 'evil.com@booking.com'],
    ['Trip.com', 'booking.com'],
    ['Evil', 'evil.com'],
    ['Booking.de', 'booking.com'],
  ])('shows the domain of %s for %s', (provider, domain) => {
    expect(domainMatchesProvider(provider, domain)).toBe(false)
  })
})
