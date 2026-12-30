import { describe, expect, it } from 'vitest'
import { opensLater } from './opensLater'

const stop = (arrival: string | null, rule: string | null, name = 'Museum') => ({
  planned_arrival: arrival,
  place: { name, opening_hours: rule },
})
const DATE = '2026-12-14' // a Monday

describe('opensLater', () => {
  it('names the opening time when the first timed stop arrives before it opens', () => {
    expect(opensLater([stop('09:00', 'Mo-Su 10:00-18:00')], DATE, false)).toEqual({ name: 'Museum', time: '10:00' })
  })

  it('gives nothing when the stop arrives after it opened', () => {
    expect(opensLater([stop('10:30', 'Mo-Su 10:00-18:00')], DATE, false)).toBeNull()
  })

  it('gives nothing for unknown or missing hours', () => {
    expect(opensLater([stop('09:00', 'sunrise-sunset')], DATE, false)).toBeNull()
    expect(opensLater([stop('09:00', null)], DATE, false)).toBeNull()
  })

  it('only looks at the first timed stop and skips untimed ones', () => {
    const stops = [stop(null, 'Mo-Su 10:00-18:00', 'A'), stop('11:00', 'Mo-Su 10:00-18:00', 'B'), stop('08:00', 'Mo-Su 10:00-18:00', 'C')]
    expect(opensLater(stops, DATE, false)).toBeNull()
  })

  it('gives nothing when the place is closed all day or has closed for the day', () => {
    expect(opensLater([stop('09:00', 'Mo off; Tu-Su 10:00-18:00')], DATE, false)).toBeNull()
    expect(opensLater([stop('19:00', 'Mo-Su 10:00-18:00')], DATE, false)).toBeNull()
  })

  it('uses the next interval after a lunch break', () => {
    expect(opensLater([stop('13:30', 'Mo-Su 09:00-13:00,14:30-18:00')], DATE, false)).toEqual({ name: 'Museum', time: '14:30' })
  })

  it('applies PH rules on a holiday', () => {
    const rule = 'Mo-Su 10:00-18:00; PH 12:00-16:00'
    expect(opensLater([stop('09:00', rule)], DATE, true)).toEqual({ name: 'Museum', time: '12:00' })
  })

  it('gives nothing without a stop', () => {
    expect(opensLater([], DATE, false)).toBeNull()
  })
})

describe('opensLater with a confirmed stop', () => {
  const early = (confirmed: string) => [{ ...stop('09:00', 'Mo-Su 10:00-18:00'), hours_confirmed_for: confirmed }]

  it('gives nothing for a stop confirmed open for that date', () => {
    expect(opensLater(early(DATE), DATE, false)).toBeNull()
  })

  it('keeps the hint when the confirmation was for another date', () => {
    expect(opensLater(early('2026-12-15'), DATE, false)).not.toBeNull()
  })
})
