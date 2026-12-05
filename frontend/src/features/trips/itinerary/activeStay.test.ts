import { describe, expect, it } from 'vitest'
import { pickActiveStay } from './activeStay'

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
