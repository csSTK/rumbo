import { describe, expect, it } from 'vitest'
import { sharesToInput, type Expense } from './api'

const base: Expense = {
  id: 'x', version: 1, trip_id: 't', day_id: null, booking_id: null, paid_by_user_id: 'u1', category: 'food',
  amount_minor: 5000, currency: 'NOK', amount_trip_minor: 500, fx_rate: '0.1', spent_on: '2026-11-10', note: null,
  split_method: 'exact',
  shares: [
    { user_id: 'u1', share_minor: 167, weight: null },
    { user_id: 'u2', share_minor: 167, weight: null },
    { user_id: 'u3', share_minor: 166, weight: null },
  ],
}

describe('sharesToInput', () => {
  it('turns exact shares back into the expense currency and keeps the sum', () => {
    const out = sharesToInput(base)
    expect(out.reduce((s, x) => s + (x.amount_minor ?? 0), 0)).toBe(5000)
    expect(out.map((s) => s.user_id)).toEqual(['u1', 'u2', 'u3'])
  })

  it('gives no exact amounts while the server has not computed the shares', () => {
    expect(sharesToInput({ ...base, amount_trip_minor: null })).toEqual([])
  })

  it('keeps weights and drops amounts for the other methods', () => {
    expect(sharesToInput({ ...base, split_method: 'shares', shares: [{ user_id: 'u1', share_minor: 1, weight: 3 }] })).toEqual([
      { user_id: 'u1', weight: 3 },
    ])
    expect(sharesToInput({ ...base, split_method: 'equal' }).every((s) => Object.keys(s).join() === 'user_id')).toBe(true)
  })
})
