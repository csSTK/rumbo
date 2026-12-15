import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { dayHours, isOpen, weekHours, type DayHours } from './openingHours'

interface Case {
  name: string
  rule: string
  type: 'day_hours' | 'is_open'
  date?: string
  moment?: string
  holiday: boolean
  frontend: DayHours | boolean | null
}

// The fixture is shared with the backend suite: a changed fixture changes both.
const fixture = JSON.parse(
  readFileSync(
    resolve(process.cwd(), '../backend/tests/planner/opening_hours_reference.json'),
    'utf8',
  ),
) as { cases: Case[] }

describe('shared opening-hours fixture', () => {
  it('has enough cases', () => {
    expect(fixture.cases.length).toBeGreaterThan(50)
  })

  for (const c of fixture.cases) {
    it(`${c.type}: ${c.name}`, () => {
      if (c.type === 'day_hours') {
        expect(dayHours(c.rule, c.date!, c.holiday)).toEqual(c.frontend)
      } else {
        expect(isOpen(c.rule, c.moment!, c.holiday)).toBe(c.frontend)
      }
    })
  }
})

describe('openingHours robustness', () => {
  it.each(['', ' ', ';', '"', '"unterminated', 'Mo', 'Mo-', '10:00', '25:00-26:00', 'Mo 10:00-', 'PH', '24/7;', ',', 'Mo,', '🙂', 'Mo 10:00-12:00 ,'])(
    'never throws for %j',
    (rule) => {
      expect(() => dayHours(rule, '2026-12-14')).not.toThrow()
      expect(() => isOpen(rule, '2026-12-14T11:00')).not.toThrow()
      expect(() => weekHours(rule, '2026-12-14')).not.toThrow()
    },
  )

  it('gives unknown for an empty rule', () => {
    expect(dayHours('', '2026-12-14')).toEqual({ kind: 'unknown', intervals: [] })
    expect(isOpen('', '2026-12-14T11:00')).toBeNull()
  })

  it('gives unknown for an invalid date or moment', () => {
    expect(dayHours('24/7', '2026-02-30')).toEqual({ kind: 'unknown', intervals: [] })
    expect(dayHours('24/7', 'garbage')).toEqual({ kind: 'unknown', intervals: [] })
    expect(isOpen('24/7', 'garbage')).toBeNull()
  })

  it('merges touching spans', () => {
    expect(dayHours('Mo 09:00-12:00,12:00-14:00', '2026-12-14')).toEqual({
      kind: 'open',
      intervals: [['09:00', '14:00']],
    })
  })
})

describe('weekHours', () => {
  it('returns seven days and applies holidays only to listed dates', () => {
    const week = weekHours('Mo-Su 10:00-18:00; PH off', '2026-12-14', ['2026-12-16'])
    expect(week).toHaveLength(7)
    expect(week[2]).toEqual({ kind: 'closed', intervals: [] })
    expect(week[1]).toEqual({ kind: 'open', intervals: [['10:00', '18:00']] })
    expect(week[3]).toEqual({ kind: 'open', intervals: [['10:00', '18:00']] })
  })

  it('crosses a month end', () => {
    const week = weekHours('Mo-Su 10:00-18:00', '2026-12-28')
    expect(week).toHaveLength(7)
    expect(week[6]!.kind).toBe('open')
  })

  it('gives seven unknown days for a bad start date', () => {
    expect(weekHours('24/7', 'nope').every((d) => d.kind === 'unknown')).toBe(true)
  })
})
