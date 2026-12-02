import { describe, expect, it } from 'vitest'
import type { Trip } from '../trips/api'
import { i18n } from '../../shared/i18n'
import { countdown, countdownLabel, groupTrips, localIsoDate } from './nextUp'

function trip(id: string, start: string | null, end: string | null): Trip {
  return {
    id,
    title: id,
    start_date: start,
    end_date: end,
    travel_style: 'road_trip',
    vehicle_profile: null,
    max_drive_minutes_per_day: null,
    ev_range_km: null,
    daily_budget_minor: null,
    daily_budget_currency: null,
    fuel_consumption_per_100: null,
    fuel_price: null,
    fuel_price_currency: null,
    fuel_price_trip: null,
    fuel_price_rate_date: null,
    currency: 'EUR',
    cover_image_url: null,
    destination_place_id: null,
    destination: null,
    origin_place_id: null,
    origin: null,
    version: 1,
    created_at: '',
    updated_at: '',
    role: 'owner',
  }
}

const TODAY = '2027-05-10'

describe('groupTrips', () => {
  it('picks the nearest upcoming trip as next up and sorts the rest into later', () => {
    const g = groupTrips(
      [trip('far', '2027-09-01', '2027-09-05'), trip('near', '2027-06-01', '2027-06-04'), trip('mid', '2027-07-01', '2027-07-02')],
      TODAY,
    )
    expect(g.next?.id).toBe('near')
    expect(g.later.map((t) => t.id)).toEqual(['mid', 'far'])
    expect(g.past).toEqual([])
  })

  it('treats a trip ending today as upcoming and one that ended yesterday as past', () => {
    const g = groupTrips([trip('ends-today', '2027-05-08', '2027-05-10'), trip('over', '2027-05-01', '2027-05-09')], TODAY)
    expect(g.next?.id).toBe('ends-today')
    expect(g.past.map((t) => t.id)).toEqual(['over'])
  })

  it('prefers an ongoing trip over a later one', () => {
    const g = groupTrips([trip('later', '2027-05-20', '2027-05-22'), trip('now', '2027-05-09', '2027-05-12')], TODAY)
    expect(g.next?.id).toBe('now')
  })

  it('puts undated trips into later, after dated ones, and never next up', () => {
    const g = groupTrips([trip('undated', null, null), trip('dated', '2027-08-01', '2027-08-03')], TODAY)
    expect(g.next?.id).toBe('dated')
    expect(g.later.map((t) => t.id)).toEqual(['undated'])
    const only = groupTrips([trip('undated', null, null)], TODAY)
    expect(only.next).toBeNull()
    expect(only.later.map((t) => t.id)).toEqual(['undated'])
  })

  it('uses the start date as end date when a trip has no end date', () => {
    const g = groupTrips([trip('one-day', '2027-05-01', null)], TODAY)
    expect(g.past.map((t) => t.id)).toEqual(['one-day'])
  })

  it('returns an empty grouping for no trips', () => {
    expect(groupTrips([], TODAY)).toEqual({ next: null, later: [], past: [] })
  })

  it('lists past trips most recent first', () => {
    const g = groupTrips([trip('a', '2027-01-01', '2027-01-03'), trip('b', '2027-03-01', '2027-03-03')], TODAY)
    expect(g.past.map((t) => t.id)).toEqual(['b', 'a'])
  })
})

describe('countdown', () => {
  it('counts whole days until the start', () => {
    expect(countdown(trip('x', '2027-05-13', '2027-05-15'), TODAY)).toEqual({ kind: 'days', days: 3 })
  })
  it('says today when the trip starts today', () => {
    expect(countdown(trip('x', TODAY, '2027-05-15'), TODAY)).toEqual({ kind: 'today' })
  })
  it('says on the road while the trip is ongoing', () => {
    expect(countdown(trip('x', '2027-05-08', '2027-05-15'), TODAY)).toEqual({ kind: 'ongoing' })
  })
  it('has no countdown without dates', () => {
    expect(countdown(trip('x', null, null), TODAY)).toBeNull()
  })
  it('works across a month and year boundary', () => {
    expect(countdown(trip('x', '2028-01-02', null), '2027-12-30')).toEqual({ kind: 'days', days: 3 })
  })
})

describe('countdownLabel', () => {
  it('words each state', () => {
    expect(countdownLabel({ kind: 'days', days: 12 }, i18n.getFixedT('en', 'home'))).toBe('12 days to go')
    expect(countdownLabel({ kind: 'days', days: 1 }, i18n.getFixedT('en', 'home'))).toBe('1 day to go')
    expect(countdownLabel({ kind: 'today' }, i18n.getFixedT('en', 'home'))).toBe('Today')
    expect(countdownLabel({ kind: 'ongoing' }, i18n.getFixedT('en', 'home'))).toBe('On the road')
  })
})

describe('localIsoDate', () => {
  it('formats the local calendar date', () => {
    expect(localIsoDate(new Date(2027, 0, 5, 23, 30))).toBe('2027-01-05')
  })
})
