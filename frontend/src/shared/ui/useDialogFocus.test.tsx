import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useRef, useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { useDialogFocus } from './useDialogFocus'

function Dialog({ onClose, withInitial }: { onClose: () => void; withInitial?: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  const second = useRef<HTMLButtonElement>(null)
  useDialogFocus(ref, { onClose, initialFocus: withInitial ? second : undefined })
  return (
    <div ref={ref} role="dialog" aria-modal="true">
      <button>first</button>
      <button ref={second}>second</button>
      <button disabled>skipped</button>
      <button>last</button>
    </div>
  )
}

function Host({ onClose = () => {}, withInitial }: { onClose?: () => void; withInitial?: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button onClick={() => setOpen(true)}>opener</button>
      <button>outside</button>
      {open && (
        <Dialog
          withInitial={withInitial}
          onClose={() => {
            onClose()
            setOpen(false)
          }}
        />
      )}
    </>
  )
}

describe('useDialogFocus', () => {
  it('focuses the first focusable element, or the requested one', async () => {
    const user = userEvent.setup()
    const { unmount } = render(<Host />)
    await user.click(screen.getByText('opener'))
    expect(screen.getByText('first')).toHaveFocus()
    unmount()
    render(<Host withInitial />)
    await userEvent.click(screen.getByText('opener'))
    expect(screen.getByText('second')).toHaveFocus()
  })

  it('traps Tab and Shift+Tab inside the dialog', async () => {
    const user = userEvent.setup()
    render(<Host />)
    await user.click(screen.getByText('opener'))
    await user.tab({ shift: true })
    expect(screen.getByText('last')).toHaveFocus()
    await user.tab()
    expect(screen.getByText('first')).toHaveFocus()
    await user.tab()
    await user.tab()
    expect(screen.getByText('last')).toHaveFocus()
  })

  it('closes on Escape and restores focus to the opener', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(<Host onClose={onClose} />)
    await user.click(screen.getByText('opener'))
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.getByText('opener')).toHaveFocus()
  })

  it('does not steal focus again when the parent re-renders with a new onClose', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<Dialog onClose={() => {}} />)
    await user.click(screen.getByText('last'))
    rerender(<Dialog onClose={() => {}} />)
    expect(screen.getByText('last')).toHaveFocus()
  })
})
