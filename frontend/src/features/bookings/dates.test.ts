import { describe, expect, it } from 'vitest'
import { isoToZonedLocal, zonedLocalToIso } from './dates'

describe('zoned datetime-local conversion', () => {
  it('reads a wall time in Lisbon summer time as one hour before UTC', () => {
    expect(zonedLocalToIso('2026-07-10T10:00', 'Europe/Lisbon')).toBe('2026-07-10T09:00:00.000Z')
  })

  it('reads a wall time in winter without the summer offset', () => {
    expect(zonedLocalToIso('2026-12-10T10:00', 'Europe/Lisbon')).toBe('2026-12-10T10:00:00.000Z')
    expect(zonedLocalToIso('2026-12-10T10:00', 'Asia/Kolkata')).toBe('2026-12-10T04:30:00.000Z')
  })

  it('round-trips through the zone', () => {
    const iso = '2026-03-29T01:30:00.000Z'
    expect(zonedLocalToIso(isoToZonedLocal(iso, 'America/New_York'), 'America/New_York')).toBe(iso)
  })

  it('returns empty or null for missing and invalid input', () => {
    expect(isoToZonedLocal(null, 'Europe/Lisbon')).toBe('')
    expect(zonedLocalToIso('', 'Europe/Lisbon')).toBeNull()
  })
})
