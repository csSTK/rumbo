import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { ProposalCard } from './ProposalCard'

const card = (ops: { op: string; label: string }[], onConfirm = vi.fn()) =>
  renderWithI18n(
    <ProposalCard
      summary="Lodging change"
      ops={ops}
      state="pending"
      canConfirm
      busy={false}
      error={null}
      onConfirm={onConfirm}
      onReject={vi.fn()}
    />,
  )

describe('ProposalCard set_lodging', () => {
  it('renders the add variant with the server label and confirm button', async () => {
    const onConfirm = vi.fn()
    card([{ op: 'set_lodging', label: 'Stay at Hotel Sintra on day 2' }], onConfirm)
    expect(screen.getByText('Stay at Hotel Sintra on day 2')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(onConfirm).toHaveBeenCalledOnce()
  })

  it('renders the move variant with the day span', () => {
    card([{ op: 'set_lodging', label: 'Change lodging to Hostel Porto on days 2-3' }])
    expect(screen.getByText('Change lodging to Hostel Porto on days 2-3')).toBeInTheDocument()
  })

  it('renders the remove variant', () => {
    card([{ op: 'set_lodging', label: 'Remove lodging Hotel Sintra' }])
    expect(screen.getByText('Remove lodging Hotel Sintra')).toBeInTheDocument()
  })

  it('shows German confirm and reject buttons', () => {
    renderWithI18n(
      <ProposalCard
        summary="Unterkunft"
        ops={[{ op: 'set_lodging', label: 'Remove lodging Hotel Sintra' }]}
        state="pending"
        canConfirm
        busy={false}
        error={null}
        onConfirm={vi.fn()}
        onReject={vi.fn()}
      />,
      { language: 'de' },
    )
    expect(screen.getByRole('button', { name: 'Bestätigen' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Ablehnen' })).toBeInTheDocument()
  })
})

describe('ProposalCard op codes', () => {
  const de = (ops: { op: string; label: string; code?: string; params?: Record<string, string | number> }[]) =>
    renderWithI18n(
      <ProposalCard summary="x" ops={ops} state="pending" canConfirm busy={false} error={null} onConfirm={vi.fn()} onReject={vi.fn()} />,
      { language: 'de' },
    )

  it('renders lodging ops in German from code and params', () => {
    de([
      { op: 'set_lodging', label: 'Stay at Hotel Sintra on days 2-3', code: 'lodging_add', params: { name: 'Hotel Sintra', first: 2, last: 3 } },
      { op: 'set_lodging', label: 'x', code: 'lodging_move_one', params: { name: 'Hostel Porto', first: 2, last: 2 } },
      { op: 'set_lodging', label: 'x', code: 'lodging_remove', params: { name: 'Hotel Sintra' } },
    ])
    expect(screen.getByText('Übernachtung in Hotel Sintra an den Tagen 2-3')).toBeInTheDocument()
    expect(screen.getByText('Unterkunft ändern auf Hostel Porto an Tag 2')).toBeInTheDocument()
    expect(screen.getByText('Unterkunft Hotel Sintra entfernen')).toBeInTheDocument()
  })

  it('renders itinerary ops in German', () => {
    de([
      { op: 'add_stop', label: 'x', code: 'add_stop', params: { name: 'Sintra', day: 2 } },
      { op: 'set_stay_nights', label: 'x', code: 'set_stay_nights', params: { name: 'Porto', old: 2, new: 3 } },
    ])
    expect(screen.getByText('Sintra zu Tag 2 hinzufügen')).toBeInTheDocument()
    expect(screen.getByText('Porto von 2 auf 3 Nächte ändern')).toBeInTheDocument()
  })
})

describe('ProposalCard add_expense', () => {
  const params = { amount: '42.50', currency: 'EUR', category: 'food', date: '2026-11-10', payer: 'Ana', split: 'exact' }
  const op = (code: string) => [{ op: 'add_expense', label: 'x', code, params }]
  it('shows amount, category, date and payer in English', () => {
    card(op('add_expense') as never)
    expect(screen.getByText('Add expense: 42.50 EUR (Food) on 11/10/2026, paid by Ana')).toBeInTheDocument()
  })
  it('names a non-equal split', () => {
    card(op('add_expense_split') as never)
    expect(screen.getByText(/paid by Ana; split: Exact amounts$/)).toBeInTheDocument()
  })
  it('renders the expense op in German with category, date and split', () => {
    renderWithI18n(
      <ProposalCard summary="x" ops={op('add_expense_split') as never} state="pending" canConfirm busy={false} error={null} onConfirm={vi.fn()} onReject={vi.fn()} />,
      { language: 'de' },
    )
    expect(
      screen.getByText('Ausgabe hinzufügen: 42.50 EUR (Essen) am 10.11.2026, bezahlt von Ana; Aufteilung: Exakte Beträge'),
    ).toBeInTheDocument()
  })
})

describe('ProposalCard summary code', () => {
  const coded = (language: 'en' | 'de', count: number, summary = '') =>
    renderWithI18n(
      <ProposalCard
        summary={summary}
        summaryCode="add_places"
        summaryParams={{ count }}
        ops={[]}
        state="pending"
        canConfirm
        busy={false}
        error={null}
        onConfirm={vi.fn()}
        onReject={vi.fn()}
      />,
      { language },
    )

  it('renders the title from the code with the plural', () => {
    coded('en', 2)
    expect(screen.getByText('Add 2 places to a day')).toBeInTheDocument()
  })

  it('uses the singular for one place', () => {
    coded('en', 1)
    expect(screen.getByText('Add 1 place to a day')).toBeInTheDocument()
  })

  it('renders the German title', () => {
    coded('de', 3)
    expect(screen.getByText('3 Orte zu einem Tag hinzufügen')).toBeInTheDocument()
  })

  it('keeps the summary text when there is one', () => {
    coded('en', 2, 'Custom summary')
    expect(screen.getByText('Custom summary')).toBeInTheDocument()
  })
})

describe('ProposalCard op without catalog text', () => {
  it('falls back to the server label when the code has no catalog key', () => {
    renderWithI18n(
      <ProposalCard
        summary="Plan"
        ops={[{ op: 'add_stay', label: 'Add stay Lisbon for 2 nights', code: 'add_stay', params: { name: 'Lisbon' } }]}
        state="pending"
        canConfirm
        busy={false}
        error={null}
        onConfirm={vi.fn()}
        onReject={vi.fn()}
      />,
    )
    expect(screen.getByText('Add stay Lisbon for 2 nights')).toBeInTheDocument()
  })
})
