import { describe, expect, it } from 'vitest'
import { i18n } from '../../../shared/i18n'
import type { Day, Leg, OriginLeg } from '../api'
import { formatBudget, formatDistance, formatDuration, legsForDay, summarize, withPlaceholderLegs } from './stats'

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
    expect(formatDistance(800)).toBe('800 m')
    expect(formatDistance(1500)).toBe('1.5 km')
  })

  it('formats distances in the UI language', async () => {
    await i18n.changeLanguage('de')
    try {
      expect(formatDistance(800)).toBe('800 m')
      expect(formatDistance(1500)).toBe('1,5 km')
    } finally {
      await i18n.changeLanguage('en')
    }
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

describe('withPlaceholderLegs city transfers', () => {
  const at = (id: string, longitude: number, latitude: number) =>
    ({ id, place: { longitude, latitude } }) as Day['stops'][number]
  const cityDay = (id: string, stayId: string | null, stops: Day['stops']) => ({ id, stay_id: stayId, stops }) as Day

  it('marks a new pair more than 20 km apart as a transfer for a city trip', () => {
    const days = [cityDay('d1', 's1', [at('a', -9.14, 38.72), at('b', -8.61, 41.15)])]
    const [placeholder] = withPlaceholderLegs(days, [], true, true)
    expect(placeholder.status).toBe('not_applicable')
  })

  it('marks a pair across two stays as a transfer even when it is close', () => {
    const days = [cityDay('d1', 's1', [at('a', 0, 0)]), cityDay('d2', 's2', [at('b', 0.009, 0)])]
    expect(withPlaceholderLegs(days, [], true, true)[0].status).toBe('not_applicable')
  })

  it('leaves a close pair of one stay uncomputed for a city trip', () => {
    const days = [cityDay('d1', 's1', [at('a', -9.14, 38.72), at('b', -9.15, 38.73)])]
    expect(withPlaceholderLegs(days, [], true, true)[0].status).toBe('uncomputed')
  })

  it('leaves a far pair uncomputed on a road trip', () => {
    const days = [cityDay('d1', 's1', [at('a', -9.14, 38.72), at('b', -8.61, 41.15)])]
    expect(withPlaceholderLegs(days, [], true, false)[0].status).toBe('uncomputed')
  })
})

const originLeg = (end: 'start' | 'end', stop_id: string, extra: Partial<OriginLeg> = {}): OriginLeg => ({
  origin_end: end,
  stop_id,
  mode: 'drive',
  distance_m: 300000,
  duration_s: 3600,
  geometry: null,
  toll_countries: ['AT'],
  ...extra,
})

describe('legsForDay with origin legs', () => {
  const days = [day('d1', ['a', 'b']), day('d2', ['c'])]
  const origin = [originLeg('start', 'a'), originLeg('end', 'c', { toll_countries: ['CH'] })]

  it('adds the start leg to the first day and the end leg to the last day', () => {
    expect(summarize(legsForDay(days, days[0], [leg('a', 'b')], origin)).tollCountries).toEqual(['AT'])
    expect(summarize(legsForDay(days, days[1], [leg('b', 'c')], origin)).tollCountries).toEqual(['CH'])
  })

  it('counts origin legs in the day and trip drive time and distance', () => {
    const legs = [leg('a', 'b'), leg('b', 'c')]
    expect(summarize(legsForDay(days, days[0], legs, origin))).toMatchObject({ seconds: 600 + 3600, meters: 10000 + 300000 })
    expect(summarize(legsForDay(days, null, legs, origin))).toMatchObject({ seconds: 600 * 2 + 3600 * 2, meters: 20000 + 600000 })
  })

  it('skips origin legs without a route and works without origin legs', () => {
    const unrouted = [originLeg('start', 'a', { duration_s: null, distance_m: null })]
    expect(legsForDay(days, days[0], [leg('a', 'b')], unrouted)).toHaveLength(1)
    expect(legsForDay(days, days[0], [leg('a', 'b')])).toHaveLength(1)
  })
})
