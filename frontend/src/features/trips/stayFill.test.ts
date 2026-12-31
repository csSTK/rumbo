import { describe, expect, it } from 'vitest'
import { planNightsFill, planStayFill, type FillDay } from './stayFill'

const days = (layout: (string | null)[]): FillDay[] => layout.map((s, i) => ({ id: `d${i + 1}`, stay_id: s }))

describe('planStayFill', () => {
  const cases: {
    name: string
    layout: (string | null)[]
    stays?: string[]
    nights: number
    dated?: boolean
    travel?: string[]
    fill: string[]
    position: number | null
  }[] = [
    { name: 'empty trip: nothing to fill, append', layout: [], nights: 3, fill: [], position: null },
    { name: 'five empty days, 3 nights: takes days 1-3 at position 0', layout: [null, null, null, null, null], nights: 3, fill: ['d1', 'd2', 'd3'], position: 0 },
    { name: 'partial fill: days 3-5 after stay A, 4 nights takes the three', layout: ['A', 'A', null, null, null], stays: ['A'], nights: 4, fill: ['d3', 'd4', 'd5'], position: 1 },
    { name: 'a travel day is skipped and ends the run', layout: [null, null, null, null], nights: 4, travel: ['d1', 'd2'], fill: ['d3', 'd4'], position: 0 },
    { name: 'travel day inside a run ends it', layout: [null, null, null, null], nights: 4, travel: ['d3'], fill: ['d1', 'd2'], position: 0 },
    { name: 'every day travel: nothing to fill', layout: [null, null], nights: 2, travel: ['d1', 'd2'], fill: [], position: null },
    { name: 'all days in stays: append', layout: ['A', 'A'], stays: ['A'], nights: 2, fill: [], position: null },
    { name: 'undated trip appends', layout: [null, null], nights: 2, dated: false, fill: [], position: null },
    { name: 'short run before a later stay takes the run, position between', layout: ['A', null, null, 'B'], stays: ['A', 'B'], nights: 4, fill: ['d2', 'd3'], position: 1 },
    { name: 'earliest run wins over a later one', layout: [null, 'A', null, null], stays: ['A'], nights: 2, fill: ['d1'], position: 0 },
  ]
  it.each(cases)('$name', ({ layout, stays, nights, dated, travel, fill, position }) => {
    const plan = planStayFill({ days: days(layout), stays: stays ?? [], nights, dated: dated ?? true, travel: new Set(travel ?? []) })
    expect(plan).toEqual({ fill, position })
  })
})

describe('planNightsFill', () => {
  const d = (layout: (string | null)[]) => days(layout)
  const none = new Set<string>()
  it('takes the stay-less days that directly follow the index, at most count', () => {
    expect(planNightsFill({ days: d(['A', null, null, 'B']), index: 1, count: 1, dated: true, travel: none })).toEqual(['d2'])
    expect(planNightsFill({ days: d(['A', null, null, 'B']), index: 1, count: 5, dated: true, travel: none })).toEqual(['d2', 'd3'])
  })
  it('stops at a day of a stay or a travel day, takes nothing on an undated trip', () => {
    expect(planNightsFill({ days: d(['A', 'B', null]), index: 1, count: 1, dated: true, travel: none })).toEqual([])
    expect(planNightsFill({ days: d(['A', null, null]), index: 1, count: 2, dated: true, travel: new Set(['d2']) })).toEqual([])
    expect(planNightsFill({ days: d(['A', null, null]), index: 1, count: 2, dated: true, travel: new Set(['d3']) })).toEqual(['d2'])
    expect(planNightsFill({ days: d(['A', null]), index: 1, count: 1, dated: false, travel: none })).toEqual([])
  })
})
