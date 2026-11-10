import { describe, expect, it } from 'vitest'
import type { Expense } from './api'
import { computeBalances, flowsFromExpenses, suggestTransfers } from './balances'

// Mirrors backend/tests/budget/test_balances.py.
const [A, B, C] = ['a', 'b', 'c']

describe('computeBalances', () => {
  it('the payer is owed and share holders owe', () => {
    const flows = [{ payer: A, total: 900, shares: { a: 300, b: 300, c: 300 } }]
    expect(computeBalances([A, B, C], flows, [])).toEqual({ a: 600, b: -300, c: -300 })
  })

  it('an expense without shares changes nothing', () => {
    expect(computeBalances([A, B], [{ payer: A, total: 500, shares: {} }], [])).toEqual({ a: 0, b: 0 })
  })

  it('a settlement moves the balance from payer to receiver', () => {
    const flows = [{ payer: A, total: 1000, shares: { a: 500, b: 500 } }]
    expect(computeBalances([A, B], flows, [{ from: B, to: A, amount: 500 }])).toEqual({ a: 0, b: 0 })
  })

  it('includes a former member with activity and sums to zero', () => {
    const balances = computeBalances([A, B], [{ payer: 'gone', total: 600, shares: { a: 300, b: 300 } }], [])
    expect(balances).toEqual({ a: -300, b: -300, gone: 600 })
    expect(Object.values(balances).reduce((x, y) => x + y, 0)).toBe(0)
  })
})

describe('suggestTransfers', () => {
  it('two people', () => {
    expect(suggestTransfers({ a: 500, b: -500 })).toEqual([{ from: B, to: A, amount: 500 }])
  })

  it('is empty when settled', () => {
    expect(suggestTransfers({ a: 0, b: 0 })).toEqual([])
  })

  it('one creditor and three debtors need three transfers', () => {
    const got = suggestTransfers({ a: 600, b: -100, c: -200, d: -300 })
    expect(got).toHaveLength(3)
    expect(new Set(got.map((t) => t.to))).toEqual(new Set([A]))
  })

  it('pairs exact matches in the fewest transfers', () => {
    expect(suggestTransfers({ a: 300, b: 700, c: -300, d: -700 })).toHaveLength(2)
  })

  it('does not depend on the input order', () => {
    const one = suggestTransfers({ a: 400, b: 100, c: -200, d: -100, e: -200 })
    const two = suggestTransfers({ e: -200, d: -100, c: -200, b: 100, a: 400 })
    expect(one).toEqual(two)
  })

  it('settles everyone in at most n-1 transfers (random)', () => {
    let seed = 7
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed % n
    }
    for (let i = 0; i < 200; i++) {
      const users = Array.from({ length: 2 + rnd(7) }, (_, k) => `u${k}`)
      const flows = Array.from({ length: 1 + rnd(10) }, () => {
        const total = 1 + rnd(10000)
        const shares: Record<string, number> = {}
        let left = total
        users.forEach((u, k) => {
          const s = k === users.length - 1 ? left : rnd(left + 1)
          shares[u] = s
          left -= s
        })
        return { payer: users[rnd(users.length)], total, shares }
      })
      const balances = computeBalances(users, flows, [])
      const transfers = suggestTransfers(balances)
      expect(transfers.length).toBeLessThanOrEqual(users.length - 1)
      const after = computeBalances(users, [], transfers.map((t) => ({ from: t.from, to: t.to, amount: t.amount })))
      for (const u of users) expect(balances[u] + after[u]).toBe(0)
    }
  })
})

describe('flowsFromExpenses', () => {
  const base = {
    id: 'x', version: 1, trip_id: 't', day_id: null, booking_id: null, paid_by_user_id: 'a', category: 'food',
    amount_minor: 900, currency: 'EUR', amount_trip_minor: 900, fx_rate: '1', spent_on: '2026-11-10', note: null,
    split_method: 'equal', shares: [{ user_id: 'a', share_minor: 450, weight: null }, { user_id: 'b', share_minor: 450, weight: null }],
  } satisfies Expense

  it('uses trip-currency amounts and shares', () => {
    const { flows, pending } = flowsFromExpenses([base])
    expect(flows).toEqual([{ payer: 'a', total: 900, shares: { a: 450, b: 450 } }])
    expect(pending).toBe(0)
  })

  it('skips unsplit expenses without counting them as pending', () => {
    expect(flowsFromExpenses([{ ...base, split_method: 'none', shares: [] }])).toEqual({ flows: [], pending: 0 })
  })

  it('counts a split expense the server has not converted or split yet as pending', () => {
    const unconverted = { ...base, amount_trip_minor: null }
    const unsplit = { ...base, shares: [{ user_id: 'a', share_minor: null, weight: null }] }
    expect(flowsFromExpenses([unconverted, unsplit])).toEqual({ flows: [], pending: 2 })
  })

  it('skips a split expense without a payer', () => {
    expect(flowsFromExpenses([{ ...base, paid_by_user_id: null }]).flows).toEqual([])
  })
})
