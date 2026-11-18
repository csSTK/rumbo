import { describe, expect, it } from 'vitest'
import type { OutboxEntry } from './db'
import { heldIds } from './held'

function entry(table: OutboxEntry['table'], id: string, over: Partial<OutboxEntry> = {}): OutboxEntry {
  return { key: `${table}:${id}`, table, id, base_version: null, deleted: false, data: {}, rev: 1, ...over }
}

describe('heldIds', () => {
  it('holds entries pointing at a quarantined create, transitively', () => {
    const held = heldIds([
      entry('days', 'd1', { quarantined: true }),
      entry('stops', 's1', { data: { day_id: 'd1' } }),
      entry('bookings', 'b1', { data: { stop_id: 's1' } }),
      entry('stops', 's2', { data: { day_id: 'other' } }),
    ])
    expect([...held].sort()).toEqual(['b1', 'd1', 's1'])
  })

  it('does not hold children of a quarantined edit of a synced row', () => {
    const held = heldIds([
      entry('days', 'd1', { base_version: 3, quarantined: true }),
      entry('stops', 's1', { data: { day_id: 'd1' } }),
    ])
    expect(held.has('s1')).toBe(false)
    expect(held.has('d1')).toBe(false)
  })
})
