import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { ProposalCard } from './ProposalCard'

vi.mock('./undo', () => ({
  useUndoState: () => ({ state: 'available', pending: false }),
  runUndo: vi.fn(async () => false),
}))

describe('ProposalCard when the undo plan no longer holds', () => {
  it('says it cannot be undone any more and focuses that text', async () => {
    await renderWithI18n(
      <ProposalCard
        messageId="m1"
        summary="x"
        ops={[{ op: 'add_stop', label: 'Add Porto' }]}
        state="confirmed"
        applied={{ op_indexes: [0], undo: [], days: [] }}
        canConfirm
        busy={false}
        error={null}
        onConfirm={vi.fn()}
        onReject={vi.fn()}
      />,
    )
    await userEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent("This can't be undone any more."))
    await waitFor(() => expect(screen.getByRole('status')).toHaveFocus())
  })
})
