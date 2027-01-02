import { screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { db } from '../../shared/offline/db'
import { USER_KEY } from '../../shared/offline/userKey'
import { membersKey } from '../trips/members/storedMembers'
import type { ProposalOp } from './api'
import { ProposalCard } from './ProposalCard'

const TRIP = 'trip-1'
const ME = 'u-me'
const ANA = 'u-ana'
const BO = 'u-bo'

const MEMBERS = [
  { user_id: ME, email: 'me@example.com', display_name: 'Me Myself', role: 'owner' },
  { user_id: ANA, email: 'ana.k@example.com', display_name: '', role: 'editor' },
  { user_id: BO, email: 'bo@example.com', display_name: 'Bo', role: 'editor' },
]

const expense = (params: Record<string, unknown>): ProposalOp => ({
  op: 'add_expense',
  label: 'Add expense',
  code: 'add_expense_split',
  params: { amount: '40.00', currency: 'EUR', category: 'food', date: '2026-11-10', split: 'exact', ...params },
})

const view = async (op: ProposalOp, language: 'en' | 'de' | 'es' | 'fr' = 'en') =>
  await renderWithI18n(
    <ProposalCard summary="x" ops={[op]} tripId={TRIP} state="pending" canConfirm busy={false} error={null} onConfirm={vi.fn()} onReject={vi.fn()} />,
    { language },
  )

describe('ProposalCard people on expenses', () => {
  beforeEach(async () => {
    await db.clearAll()
    // Offline: the member list and my id come from the device.
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('offline'))))
    await db.setMeta(membersKey(TRIP), MEMBERS)
    await db.setMeta(USER_KEY, ME)
  })

  it('names the payer and sharers from the stored members: You, the email local part, the display name', async () => {
    await view(
      expense({
        payer_id: ANA,
        shares: [
          { user_id: ME, amount: '30.00' },
          { user_id: ANA, amount: '10.00' },
        ],
      }),
    )
    expect(await screen.findByText(/paid by ana\.k;/)).toBeInTheDocument()
    expect(screen.getByText('You: €30.00')).toBeInTheDocument()
    expect(screen.getByText('ana.k: €10.00')).toBeInTheDocument()
  })

  it('uses the in-sentence form for me as payer and the standalone form in share lines', async () => {
    await view(expense({ payer_id: ME, shares: [{ user_id: BO, weight: 2 }, { user_id: ME, weight: 1 }] }), 'de')
    expect(await screen.findByText(/bezahlt von dir;/)).toBeInTheDocument()
    // My id and the stored members load separately: wait for the names, not only for me.
    expect(await screen.findByText('Bo: Gewicht 2')).toBeInTheDocument()
    expect(screen.getByText('Du: Gewicht 1')).toBeInTheDocument()
  })

  it.each([
    ['en', /paid by you;/, /paid by someone;/],
    ['de', /bezahlt von dir;/, /bezahlt von jemandem;/],
    ['es', /pagado por ti;/, /pagado por alguien;/],
    ['fr', /payée par toi ;/, /payée par quelqu’un ;/],
  ] as const)('words me and an unknown payer inside the sentence (%s)', async (language, mine, unknown) => {
    const first = await view(expense({ payer_id: ME }), language)
    expect(await screen.findByText(mine)).toBeInTheDocument()
    first.unmount()
    await view(expense({ payer_id: 'u-gone' }), language)
    expect(await screen.findByText(unknown)).toBeInTheDocument()
  })

  it('names another member as payer by their name', async () => {
    await view(expense({ payer_id: BO }), 'de')
    expect(await screen.findByText(/bezahlt von Bo;/)).toBeInTheDocument()
  })

  it('shows older proposals that carry only names without the stored English Member', async () => {
    await view(expense({ payer: 'Member', shares: [{ user_id: 'u-gone', name: 'Member', amount: '5.00' }, { user_id: 'u-old', name: 'Cleo', amount: '1.00' }] }))
    expect(await screen.findByText(/paid by someone;/)).toBeInTheDocument()
    expect(screen.getByText('Someone: €5.00')).toBeInTheDocument()
    expect(screen.getByText('Cleo: €1.00')).toBeInTheDocument()
    expect(screen.queryByText(/Member/)).not.toBeInTheDocument()
  })
})
