import { describe, expect, it } from 'vitest'
import { timeOfDay } from '../../features/bookings/dates'
import { transportForDay, type TransportPlace } from '../../features/bookings/transport'
import type { Booking } from '../../features/bookings/api'
import { createFormatters } from './formatters'

describe('one clock format per language', () => {
  const places = new Map<string, TransportPlace>([['lis', { name: 'Lisboa', timezone: 'Europe/Lisbon' }]])
  const flight = {
    id: 'b', version: 1, trip_id: 't', stop_id: null, type: 'flight', provider: null, confirmation_code: null,
    starts_at: '2027-03-10T18:05:00Z', ends_at: '2027-03-10T20:15:00Z', start_place_id: 'lis', end_place_id: 'lis', price_minor: null,
    currency: null, details: {}, has_attachment: false, source: 'manual',
  } as Booking

  it('shows 18:05 in English by formatClock, formatTime, timeOfDay and the transport row', () => {
    const f = createFormatters('en')
    const row = transportForDay([flight], places, { start_date: '2027-03-10' }, { position: 0 })[0]
    expect(f.formatClock('18:05')).toBe('18:05')
    expect(f.formatTime('2027-03-10T18:05:00Z', 'Europe/Lisbon')).toBe('18:05')
    expect(timeOfDay('2027-03-10T18:05:00Z', 'Europe/Lisbon')).toBe('18:05')
    expect(row.localTime).toBe('18:05')
  })

  it('shows midnight hours as 00:xx in English', () => {
    expect(createFormatters('en').formatTime('2027-03-10T00:30:00Z', 'UTC')).toBe('00:30')
  })
})
