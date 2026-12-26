import { describe, expect, it } from 'vitest'
import type { Stay } from '../api'
import { highlightedStay, pickActiveStay, resolveOpenStay } from './activeStay'

describe('pickActiveStay', () => {
  it('is none while no stay section is in view', () => {
    expect(pickActiveStay(new Set(), ['a', 'b'])).toBeNull()
  })

  it('picks the topmost visible stay in trip order, whatever order they became visible in', () => {
    expect(pickActiveStay(new Set(['b', 'a']), ['a', 'b', 'c'])).toBe('a')
    expect(pickActiveStay(new Set(['c', 'b']), ['a', 'b', 'c'])).toBe('b')
  })

  it('ignores a visible id that is no longer a stay', () => {
    expect(pickActiveStay(new Set(['gone']), ['a'])).toBeNull()
  })
})

const stays = (...ids: string[]) => ids.map((id) => ({ id, days: [{ id: `d-${id}` }] })) as unknown as Stay[]

describe('resolveOpenStay', () => {
  it('starts a trip with one city unfolded and several folded while untouched', () => {
    expect(resolveOpenStay(undefined, stays('a'))).toBe('a')
    expect(resolveOpenStay(undefined, stays('a', 'b'))).toBeNull()
  })

  it('keeps what the user chose, including all folded', () => {
    expect(resolveOpenStay(null, stays('a'))).toBeNull()
    expect(resolveOpenStay('b', stays('a', 'b'))).toBe('b')
  })

  it('keeps the city of the open day unfolded, whatever was chosen and however many cities there are', () => {
    expect(resolveOpenStay(undefined, stays('a', 'b'), 'd-a')).toBe('a')
    expect(resolveOpenStay(null, stays('a', 'b'), 'd-b')).toBe('b')
    expect(resolveOpenStay('a', stays('a', 'b'), 'd-b')).toBe('b')
  })

  it('falls back to the choice when the open day is in no city', () => {
    expect(resolveOpenStay('a', stays('a', 'b'), 'loose')).toBe('a')
    expect(resolveOpenStay(undefined, stays('a'), 'loose')).toBe('a')
  })

  it('treats a chosen city that is gone as none', () => {
    expect(resolveOpenStay('gone', stays('a', 'b'))).toBeNull()
  })
})

describe('highlightedStay', () => {
  it('prefers the unfolded city over the section in view in the Cities view', () => {
    expect(highlightedStay('cities', 'a', 'b')).toBe('a')
  })

  it('follows the section in view when no city is unfolded or in Day by day', () => {
    expect(highlightedStay('cities', null, 'b')).toBe('b')
    expect(highlightedStay('days', 'a', 'b')).toBe('b')
    expect(highlightedStay('days', 'a', null)).toBeNull()
  })
})
