import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { ConfirmDialog } from './ConfirmDialog'

function Host({ onConfirm = vi.fn() }: { onConfirm?: () => void }) {
  const [open, setOpen] = useState(false)
  const [renders, setRenders] = useState(0)
  return (
    <>
      <button onClick={() => setOpen(true)}>delete trip</button>
      <button onClick={() => setRenders(renders + 1)}>rerender</button>
      {open && (
        <ConfirmDialog
          title="Delete?"
          message="Gone for good."
          confirmLabel="Delete"
          onConfirm={onConfirm}
          onCancel={() => setOpen(false)}
        />
      )}
    </>
  )
}

describe('ConfirmDialog', () => {
  it('focuses Cancel, traps Tab, and restores focus to the opener on Escape', async () => {
    const user = userEvent.setup()
    render(<Host />)
    await user.click(screen.getByText('delete trip'))
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Delete' })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus()
    await user.tab({ shift: true })
    expect(screen.getByRole('button', { name: 'Delete' })).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(screen.getByText('delete trip')).toHaveFocus()
  })

  it('keeps focus on Delete when the parent re-renders with a fresh onCancel', () => {
    const { rerender } = render(
      <ConfirmDialog title="t" message="m" confirmLabel="Delete" onConfirm={() => {}} onCancel={() => {}} />,
    )
    screen.getByRole('button', { name: 'Delete' }).focus()
    rerender(
      <ConfirmDialog title="t" message="m" confirmLabel="Delete" onConfirm={() => {}} onCancel={() => {}} />,
    )
    expect(screen.getByRole('button', { name: 'Delete' })).toHaveFocus()
  })

  it('renders children inside the dialog and disables Confirm on request', async () => {
    const onConfirm = vi.fn()
    const user = userEvent.setup()
    render(
      <ConfirmDialog title="t" message="m" confirmLabel="Delete" confirmDisabled onConfirm={onConfirm} onCancel={() => {}}>
        <p role="status">Extra content</p>
      </ConfirmDialog>,
    )
    expect(screen.getByRole('alertdialog')).toContainElement(screen.getByRole('status'))
    const del = screen.getByRole('button', { name: 'Delete' })
    expect(del).toBeDisabled()
    await user.click(del)
    expect(onConfirm).not.toHaveBeenCalled()
  })
})
