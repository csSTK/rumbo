import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Booking } from './api'
import { isMine, readMineFilter, writeMineFilter } from './mine'

const b = (traveller_ids?: string[]) => ({ id: 'x', traveller_ids }) as unknown as Booking

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('isMine', () => {
  it('includes bookings for everyone (empty or missing travellers) and those listing me', () => {
    expect(isMine(b([]), 'me')).toBe(true)
    expect(isMine(b(undefined), 'me')).toBe(true)
    expect(isMine(b(['me', 'other']), 'me')).toBe(true)
    expect(isMine(b(['other']), 'me')).toBe(false)
  })
})

describe('mine filter storage', () => {
  it('remembers the choice per trip', () => {
    expect(readMineFilter('t1')).toBe(false)
    writeMineFilter('t1', true)
    expect(readMineFilter('t1')).toBe(true)
    expect(readMineFilter('t2')).toBe(false)
    writeMineFilter('t1', false)
    expect(readMineFilter('t1')).toBe(false)
  })

  it('works when storage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    expect(readMineFilter('t1')).toBe(false)
    expect(() => writeMineFilter('t1', true)).not.toThrow()
  })
})
