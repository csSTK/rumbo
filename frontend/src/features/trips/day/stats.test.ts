import { describe, expect, it } from 'vitest'
import type { Day, Leg } from '../api'
import { formatBudget, formatDistance, formatDuration, legsForDay, summarize } from './stats'

const stop = (id: string) => ({ id }) as Day['stops'][number]
const day = (id: string, ids: string[]) => ({ id, stops: ids.map(stop) }) as Day
const leg = (from: string, to: string, extra: Partial<Leg> = {}): Leg => ({
  from_stop_id: from,
  to_stop_id: to,
  status: 'computed',
  mode: 'drive',
  distance_m: 10000,
  duration_s: 600,
  geometry: null,
  toll_countries: [],
  ...extra,
})

describe('formatters', () => {
  it('formats durations and distances', () => {
    expect(formatDuration(45 * 60)).toBe('45 min')
    expect(formatDuration(3600 + 20 * 60)).toBe('1 h 20 min')
    expect(formatDuration(2 * 3600)).toBe('2 h')
    expect(formatDistance(40000)).toBe('40 km')
    expect(formatDistance(800)).toBe('0.8 km')
  })
})

describe('legsForDay', () => {
  it('uses the leg arriving at each stop, including the drive from the previous day', () => {
    const days = [day('d1', ['a', 'b']), day('d2', ['c', 'd'])]
    const legs = [leg('a', 'b'), leg('b', 'c'), leg('c', 'd')]
    expect(legsForDay(days, days[1], legs).map((l) => l.to_stop_id)).toEqual(['c', 'd'])
  })

  it('reports a missing leg as a pending placeholder', () => {
    const days = [day('d1', ['a', 'b'])]
    const [pair] = legsForDay(days, days[0], [])
    expect(pair).toMatchObject({ from_stop_id: 'a', to_stop_id: 'b', status: 'uncomputed' })
  })
})

describe('summarize', () => {
  it('sums computed legs and counts unknown ones', () => {
    const s = summarize([leg('a', 'b'), leg('b', 'c', { status: 'uncomputed', duration_s: null, distance_m: null })])
    expect(s).toMatchObject({ seconds: 600, meters: 10000, unknown: 1, applicable: true })
  })

  it('collects toll countries once, sorted', () => {
    const s = summarize([leg('a', 'b', { toll_countries: ['PT', 'ES'] }), leg('b', 'c', { toll_countries: ['PT'] })])
    expect(s.tollCountries).toEqual(['ES', 'PT'])
  })

  it('is not applicable when every leg is not_applicable', () => {
    expect(summarize([leg('a', 'b', { status: 'not_applicable' })]).applicable).toBe(false)
  })
})

describe('formatBudget exponents', () => {
  it('shows EUR with two decimals', () => {
    expect(formatBudget(6000, 'EUR', 3)).toBe('€180.00 / 3 days')
  })
  it('treats JPY minor units as whole yen', () => {
    expect(formatBudget(5000, 'JPY', 2)).toBe('¥10,000 / 2 days')
  })
})
