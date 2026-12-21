import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isTransfer } from './transferRule'

interface Case {
  name: string
  city: boolean
  same_stay: boolean
  from: [number, number]
  to: [number, number]
  transfer: boolean
}

// The fixture is shared with the backend suite (trips/legs.py is_transfer): a changed fixture changes both.
const fixture = JSON.parse(
  readFileSync(resolve(process.cwd(), '../backend/tests/trips/transfer_reference.json'), 'utf8'),
) as { cases: Case[] }

describe('isTransfer', () => {
  it.each(fixture.cases)('$name', (c) => {
    const point = ([longitude, latitude]: [number, number]) => ({ longitude, latitude })
    expect(isTransfer(c.city, point(c.from), point(c.to), 's1', c.same_stay ? 's1' : 's2')).toBe(c.transfer)
  })

  it('treats a stay and no stay as different stays', () => {
    const p = { longitude: 0, latitude: 0 }
    expect(isTransfer(true, p, p, 's1', null)).toBe(true)
    expect(isTransfer(true, p, p, null, null)).toBe(false)
  })
})
