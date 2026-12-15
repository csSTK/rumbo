import { describe, expect, it } from 'vitest'
import type { ChecklistItem } from '../../checklist/api'
import type { VaultDocument } from '../../documents/api'
import { balanceSummary, expiringDocuments, packingProgress } from './preTripData'

const item = (id: string, over: Partial<ChecklistItem> = {}) =>
  ({ id, assignee_user_id: null, checked_at: null, ...over }) as ChecklistItem
const doc = (id: string, expires_on: string | null, trip_id: string | null = null) =>
  ({ id, title: id, kind: 'passport', expires_on, trip_id }) as VaultDocument

describe('packingProgress', () => {
  it('counts all items and the ones assigned to me', () => {
    const p = packingProgress(
      [item('a', { checked_at: 'x' }), item('b'), item('c', { assignee_user_id: 'me', checked_at: 'x' }), item('d', { assignee_user_id: 'me' }), item('e', { assignee_user_id: 'me' })],
      'me',
    )
    expect(p).toEqual({ total: 5, checked: 2, mineTotal: 3, mineChecked: 1 })
  })
})

describe('expiringDocuments', () => {
  it('lists documents expiring on or before the trip end, expired ones included, soonest first', () => {
    const docs = [doc('late', '2027-01-01'), doc('during', '2026-12-12'), doc('expired', '2026-01-01'), doc('none', null), doc('end', '2026-12-14')]
    expect(expiringDocuments(docs, 't1', '2026-12-10', '2026-12-14').map((d) => d.id)).toEqual(['expired', 'during', 'end'])
  })
  it('uses the start date when there is no end date and skips documents of other trips', () => {
    const docs = [doc('a', '2026-12-10'), doc('b', '2026-12-11'), doc('c', '2026-12-01', 'other'), doc('d', '2026-12-01', 't1')]
    expect(expiringDocuments(docs, 't1', '2026-12-10', null).map((d) => d.id)).toEqual(['d', 'a'])
  })
})

describe('balanceSummary', () => {
  it('counts open transfers and my balance', () => {
    const s = balanceSummary(['me', 'bob'], [{ payer: 'me', total: 1000, shares: { me: 500, bob: 500 } }], [], 'me')
    expect(s).toEqual({ open: 1, mine: 500 })
  })
  it('is empty when everything is settled', () => {
    const s = balanceSummary(['me', 'bob'], [{ payer: 'me', total: 1000, shares: { me: 500, bob: 500 } }], [{ from: 'bob', to: 'me', amount: 500 }], 'me')
    expect(s).toEqual({ open: 0, mine: 0 })
  })
})
