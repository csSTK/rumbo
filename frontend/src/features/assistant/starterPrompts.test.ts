import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { Issue } from '../trips/api'
import { MAX_STARTERS, pickStarters, type StarterInput } from './starterPrompts'

const issue = (code: Issue['code'], day_id: string | null): Issue => ({ severity: 'warning', day_id, stop_id: null, code, message: '' })
const days = [
  { id: 'd1', number: 1, sleepsSomewhere: true },
  { id: 'd2', number: 2, sleepsSomewhere: true },
  { id: 'd3', number: 3, sleepsSomewhere: false },
]
const base: StarterInput = { style: 'road_trip', issues: [], days, budgetSet: false, bookingsToday: 0 }
const keys = (input: Partial<StarterInput>) => pickStarters({ ...base, ...input }).map((s) => s.key)

describe('pickStarters', () => {
  it('falls back to three generic starters when nothing is special', () => {
    expect(keys({})).toEqual(['checkTrip', 'suggestPlaces', 'busiestDay'])
  })

  it('suggests fixing the open overfull day before the first one', () => {
    const issues = [issue('day_overfull', 'd1'), issue('day_overfull', 'd2')]
    const starters = pickStarters({ ...base, issues, openDay: { id: 'd2', number: 2 } })
    expect(starters[0]).toMatchObject({ key: 'fixOverfull', params: { day: 2 } })
    expect(pickStarters({ ...base, issues })[0].params).toEqual({ day: 1 })
  })

  it('suggests shortening a drive that is too long', () => {
    expect(pickStarters({ ...base, issues: [issue('drive_time_exceeded', 'd2')] })[0]).toMatchObject({ key: 'shortenDrive', params: { day: 2 } })
  })

  it('words the lodging starter by travel style and skips city trips', () => {
    const open = { openDay: { id: 'd3', number: 3 } }
    expect(keys(open)).toContain('lodgingRoad')
    expect(keys({ ...open, style: 'backpacking' })).toContain('lodgingBackpacking')
    expect(keys({ ...open, style: 'city_trip' })).not.toContain('lodgingRoad')
    expect(keys({ issues: [issue('no_overnight', 'd3')] })).toContain('lodgingRoad')
  })

  it('adds budget, bookings today and weather on the open day', () => {
    const picked = keys({ budgetSet: true, bookingsToday: 2, openDay: { id: 'd1', number: 1 }, issues: [issue('weather', 'd1')] })
    expect(picked).toEqual(['weatherDay', 'bookingsToday', 'budgetLeft'])
    expect(keys({ issues: [issue('weather', 'd2')], openDay: { id: 'd1', number: 1 } })).not.toContain('weatherDay')
  })

  it('shows at most four starters without duplicates', () => {
    const picked = pickStarters({
      ...base,
      style: 'backpacking',
      issues: [issue('day_overfull', 'd1'), issue('drive_time_exceeded', 'd2'), issue('no_overnight', 'd3'), issue('weather', 'd1'), issue('day_overfull', 'd2')],
      openDay: { id: 'd1', number: 1 },
      budgetSet: true,
      bookingsToday: 1,
    })
    expect(picked.length).toBe(MAX_STARTERS)
    expect(new Set(picked.map((s) => s.id)).size).toBe(picked.length)
  })

  it('ignores issues of days that are not in the trip', () => {
    expect(keys({ issues: [issue('day_overfull', 'gone')] })).toEqual(['checkTrip', 'suggestPlaces', 'busiestDay'])
  })

  it('has an en and a de text for every starter, in du-form', () => {
    const read = (lng: string) => JSON.parse(readFileSync(`src/locales/${lng}/assistant.json`, 'utf8')).starters as Record<string, string>
    const all = ['fixOverfull', 'shortenDrive', 'lodgingRoad', 'lodgingBackpacking', 'weatherDay', 'bookingsToday', 'budgetLeft', 'checkTrip', 'suggestPlaces', 'busiestDay']
    for (const lng of ['en', 'de']) for (const key of all) expect(read(lng)[key], `${lng}.${key}`).toBeTruthy()
    expect(Object.values(read('de')).join(' ')).not.toMatch(/\b(Sie|Ihr|Ihre|Ihren)\b/)
  })
})
