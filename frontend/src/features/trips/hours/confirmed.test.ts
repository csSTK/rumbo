import { describe, expect, it } from 'vitest'
import type { Day, Issue, Stop } from '../api'
import { isConfirmedOpen, withoutConfirmedHours } from './confirmed'

const stop = (id: string, confirmed: string | null) => ({ id, hours_confirmed_for: confirmed }) as Stop
const day = (id: string, position: number, stops: Stop[]) => ({ id, position, stops }) as Day
const issue = (code: Issue['code'], stop_id: string): Issue => ({ severity: 'warning', day_id: 'd1', stop_id, code, message: code })

const START = '2026-11-09'

describe('isConfirmedOpen', () => {
  it('counts only for the date the confirmation was given for', () => {
    expect(isConfirmedOpen(stop('s', START), START)).toBe(true)
    expect(isConfirmedOpen(stop('s', '2026-11-10'), START)).toBe(false)
    expect(isConfirmedOpen(stop('s', null), START)).toBe(false)
    expect(isConfirmedOpen({}, null)).toBe(false)
  })
})

describe('withoutConfirmedHours', () => {
  const issues = [
    issue('closed', 's1'), issue('closed_all_day', 's1'), issue('closes_during_visit', 's1'), issue('day_overfull', 's1'),
    issue('closed', 's2'),
  ]
  const days = [day('d1', 0, [stop('s1', START), stop('s2', null)])]

  it('drops the three opening-hours codes of a confirmed stop and keeps the rest', () => {
    expect(withoutConfirmedHours(issues, days, START).map((i) => `${i.code}:${i.stop_id}`)).toEqual(['day_overfull:s1', 'closed:s2'])
  })

  it('brings the warnings back when the stop or the trip moves to another date', () => {
    expect(withoutConfirmedHours(issues, [day('d1', 1, days[0].stops)], START)).toHaveLength(5)
    expect(withoutConfirmedHours(issues, days, '2026-11-16')).toHaveLength(5)
    expect(withoutConfirmedHours(issues, days, null)).toHaveLength(5)
  })
})
