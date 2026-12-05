import { describe, expect, it } from 'vitest'
import { findReferences, type RefContext } from './references'

const ctx: RefContext = {
  dayCount: 3,
  stops: [
    { id: 's1', dayId: 'd1', name: 'Sintra' },
    { id: 's2', dayId: 'd2', name: 'Cabo da Roca' },
    { id: 's3', dayId: 'd2', name: 'Cabo' },
  ],
}
const kinds = (text: string) => findReferences(text, ctx).map((s) => (s.type === 'text' ? s.text : `${s.type}:${s.text}`))

describe('findReferences', () => {
  it('finds English and German day references', () => {
    expect(kinds('See Day 2 and tag 3.')).toEqual(['See ', 'day:Day 2', ' and ', 'day:tag 3', '.'])
  })
  it('keeps out-of-range day numbers as text', () => {
    expect(kinds('Day 9 and Day 0')).toEqual(['Day 9 and Day 0'])
  })
  it('matches stop names whole-word and case-insensitively', () => {
    expect(kinds('Visit sintra today')).toEqual(['Visit ', 'stop:sintra', ' today'])
    expect(kinds('Sintras and xSintra')).toEqual(['Sintras and xSintra'])
  })
  it('prefers the longest stop name', () => {
    const s = findReferences('Cabo da Roca', ctx)
    expect(s).toHaveLength(1)
    expect(s[0]).toMatchObject({ type: 'stop', stop: { id: 's2' } })
  })
  it('links a stop named like a day over the day at the same position', () => {
    const c: RefContext = { dayCount: 3, stops: [{ id: 'cafe', dayId: 'd1', name: 'Day 1 Cafe' }] }
    expect(findReferences('Visit Day 1 Cafe today', c)).toEqual([
      { type: 'text', text: 'Visit ' },
      { type: 'stop', text: 'Day 1 Cafe', stop: c.stops[0] },
      { type: 'text', text: ' today' },
    ])
  })
  it('does not break on regex characters in names', () => {
    const c: RefContext = { dayCount: 1, stops: [{ id: 'x', dayId: 'd', name: 'Café (Alt)' }] }
    expect(findReferences('Café (Alt) ok', c)[0]).toMatchObject({ type: 'stop' })
  })
  it('returns plain text unchanged', () => {
    expect(findReferences('nothing here', ctx)).toEqual([{ type: 'text', text: 'nothing here' }])
  })
})
