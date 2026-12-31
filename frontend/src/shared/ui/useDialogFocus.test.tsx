import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useRef, useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { FOCUSABLE, isFocusable, useDialogFocus } from './useDialogFocus'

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

function Nested({ onInner, onOuter }: { onInner: () => void; onOuter: () => void }) {
  const [inner, setInner] = useState(true)
  const [outer, setOuter] = useState(true)
  return (
    <>
      {outer && (
        <Dialog
          onClose={() => {
            onOuter()
            setOuter(false)
          }}
        />
      )}
      {outer && inner && (
        <Dialog
          onClose={() => {
            onInner()
            setInner(false)
          }}
        />
      )}
    </>
  )
}

describe('useDialogFocus stacking and selector', () => {
  it('lets only the topmost dialog handle Escape', async () => {
    const user = userEvent.setup()
    const onInner = vi.fn()
    const onOuter = vi.fn()
    render(<Nested onInner={onInner} onOuter={onOuter} />)
    await user.keyboard('{Escape}')
    expect(onInner).toHaveBeenCalledTimes(1)
    expect(onOuter).not.toHaveBeenCalled()
    await user.keyboard('{Escape}')
    expect(onOuter).toHaveBeenCalledTimes(1)
  })

  it('does not let Escape reach other document listeners', async () => {
    const user = userEvent.setup()
    const other = vi.fn()
    document.addEventListener('keydown', other)
    render(<Host />)
    await user.click(screen.getByText('opener'))
    await user.keyboard('{Escape}')
    document.removeEventListener('keydown', other)
    expect(other).not.toHaveBeenCalled()
  })

  it('lets a widget marked data-dialog-escape consume Escape first without closing the dialog', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    const onWidgetKey = vi.fn()
    function WithWidget() {
      const ref = useRef<HTMLDivElement>(null)
      useDialogFocus(ref, { onClose })
      return (
        <div ref={ref} role="dialog" aria-modal="true">
          <div data-dialog-escape="">
            <input aria-label="combo" onKeyDown={(e) => e.key === 'Escape' && onWidgetKey()} />
          </div>
          <button>plain</button>
        </div>
      )
    }
    render(<WithWidget />)
    await user.click(screen.getByLabelText('combo'))
    await user.keyboard('{Escape}')
    expect(onWidgetKey).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
    await user.click(screen.getByText('plain'))
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('keeps Tab trapped when focus lands on an end guard (iframe escape)', async () => {
    const user = userEvent.setup()
    render(<Host />)
    await user.click(screen.getByText('opener'))
    const guards = document.querySelectorAll<HTMLElement>('[data-focus-guard]')
    expect(guards).toHaveLength(2)
    guards[1].focus()
    expect(screen.getByText('first')).toHaveFocus()
    guards[0].focus()
    expect(screen.getByText('last')).toHaveFocus()
  })

  it('selects iframe, summary, contenteditable and skips inert, disabled fieldset and hidden content', () => {
    document.body.innerHTML = `<div id="r">
      <iframe id="a"></iframe><details><summary id="b">s</summary></details>
      <div contenteditable="true" id="c"></div><video controls id="d"></video>
      <div inert><button id="e">x</button></div>
      <fieldset disabled><input id="f" /></fieldset>
      <div style="display:none"><button id="g">x</button></div>
      <button id="h">ok</button></div>`
    const root = document.getElementById('r') as HTMLElement
    const ids = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)]
      .filter((el) => isFocusable(el, root))
      .map((el) => el.id)
    expect(ids).toEqual(['a', 'b', 'c', 'd', 'h'])
  })
})
