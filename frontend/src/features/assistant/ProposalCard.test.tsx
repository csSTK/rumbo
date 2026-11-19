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
