import { readFileSync } from 'node:fs'
import { createEvent, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Sheet } from './Sheet'

afterEach(() => vi.unstubAllGlobals())

function stubReducedMotion() {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('reduce'),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
}

function Host({ onClosed, dismissible }: { onClosed?: () => void; dismissible?: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button onClick={() => setOpen(true)}>Open</button>
      {open && (
        <Sheet
          label="Demo sheet"
          dismissible={dismissible}
          onClose={() => {
            onClosed?.()
            setOpen(false)
          }}
        >
          <input aria-label="One" />
          <button>Two</button>
        </Sheet>
      )}
    </>
  )
}

/**
 * Fires a pointer drag with deterministic event timestamps. The sheet derives drag velocity from
 * `event.timeStamp`, which jsdom takes from the real clock, so a CPU stall between the events
 * would otherwise change the velocity. `durationMs` is the simulated time between down and move.
 */
function drag(handle: HTMLElement, from: number, to: number, durationMs = 100) {
  const fire = (type: 'pointerDown' | 'pointerMove' | 'pointerUp', clientY: number, at: number) => {
    const event = createEvent[type](handle, { pointerId: 1, clientY })
    Object.defineProperty(event, 'timeStamp', { value: at })
    fireEvent(handle, event)
  }
  fire('pointerDown', from, 1000)
  fire('pointerMove', to, 1000 + durationMs)
  fire('pointerUp', to, 1000 + durationMs)
}

describe('Sheet', () => {
  it('is a labelled modal dialog', async () => {
    render(<Host />)
    await userEvent.click(screen.getByRole('button', { name: 'Open' }))
    const dialog = screen.getByRole('dialog', { name: 'Demo sheet' })
    expect(dialog).toHaveAttribute('aria-modal', 'true')
  })

  it('moves focus in, traps Tab and restores focus on close', async () => {
    const user = userEvent.setup()
    render(<Host />)
    const opener = screen.getByRole('button', { name: 'Open' })
    await user.click(opener)
    expect(screen.getByLabelText('One')).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Two' })).toHaveFocus()
    await user.tab()
    expect(screen.getByLabelText('One')).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(opener).toHaveFocus()
  })

  it('closes on a backdrop click but not on a click inside', async () => {
    const onClosed = vi.fn()
    const user = userEvent.setup()
    render(<Host onClosed={onClosed} />)
    await user.click(screen.getByRole('button', { name: 'Open' }))
    await user.click(screen.getByLabelText('One'))
    expect(onClosed).not.toHaveBeenCalled()
    await user.click(screen.getByRole('dialog').parentElement!)
    expect(onClosed).toHaveBeenCalledTimes(1)
  })

  it('dismisses when the grabber is dragged down far enough', async () => {
    stubReducedMotion()
    const onClosed = vi.fn()
    render(<Host onClosed={onClosed} />)
    await userEvent.click(screen.getByRole('button', { name: 'Open' }))
    drag(screen.getByTestId('sheet-grabber'), 100, 400)
    expect(onClosed).toHaveBeenCalledTimes(1)
  })

  it('stays open after a small drag', async () => {
    stubReducedMotion()
    const onClosed = vi.fn()
    render(<Host onClosed={onClosed} />)
    await userEvent.click(screen.getByRole('button', { name: 'Open' }))
    const dialog = screen.getByRole('dialog')
    Object.defineProperty(dialog, 'offsetHeight', { value: 600 })
    drag(screen.getByTestId('sheet-grabber'), 100, 110)
    expect(onClosed).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })
})

describe('Sheet dismiss spring', () => {
  it('calls onClose once when Escape closes the sheet while the dismiss spring runs', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }))
    const frames = new Map<number, FrameRequestCallback>()
    let next = 1
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      frames.set(next, cb)
      return next++
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => void frames.delete(id))
    const onClosed = vi.fn()
    const user = userEvent.setup()
    render(<Host onClosed={onClosed} />)
    await user.click(screen.getByRole('button', { name: 'Open' }))
    Object.defineProperty(screen.getByRole('dialog'), 'offsetHeight', { value: 600 })
    drag(screen.getByTestId('sheet-grabber'), 100, 500)
    expect(frames.size).toBe(1)
    await user.keyboard('{Escape}')
    expect(onClosed).toHaveBeenCalledTimes(1)
    for (let i = 0; i < 400 && frames.size > 0; i++) {
      const [id, cb] = [...frames][0]
      frames.delete(id)
      cb(performance.now() + (i + 1) * 16)
    }
    expect(onClosed).toHaveBeenCalledTimes(1)
  })
})

describe('Sheet dismissible=false', () => {
  it('ignores Escape, the backdrop and a long swipe, and springs the panel back', async () => {
    stubReducedMotion()
    const onClosed = vi.fn()
    const user = userEvent.setup()
    render(<Host onClosed={onClosed} dismissible={false} />)
    await user.click(screen.getByRole('button', { name: 'Open' }))
    const dialog = screen.getByRole('dialog')
    Object.defineProperty(dialog, 'offsetHeight', { value: 600 })
    await user.keyboard('{Escape}')
    await user.click(dialog.parentElement!)
    drag(screen.getByTestId('sheet-grabber'), 100, 500)
    expect(onClosed).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(dialog.style.transform).toBe('translateY(0px)')
  })
})

describe('Sheet layering', () => {
  it('renders into document.body so an ancestor stacking context cannot trap it', async () => {
    render(
      <div data-testid="panel" style={{ position: 'fixed', zIndex: 2 }}>
        <Host />
      </div>,
    )
    await userEvent.click(screen.getByText('Open'))
    const dialog = screen.getByRole('dialog')
    expect(screen.getByTestId('panel').contains(dialog)).toBe(false)
    expect(dialog.closest('.sheet-backdrop')?.parentElement).toBe(document.body)
  })
})

describe('full-screen overlays and the sync conflict panel', () => {
  it.each([
    ['src/shared/ui/sheet.css', '.sheet-backdrop'],
    ['src/features/budget/budget.css', '.budget-backdrop'],
    ['src/features/documents/documents.css', '.documents-sheet__backdrop'],
    ['src/features/auth/sign-out.css', '.sign-out-confirm__backdrop'],
    ['src/features/journal/journal.css', '.photo-viewer'],
  ])('%s: %s starts below the sync panel', (file, selector) => {
    const css = readFileSync(file, 'utf8')
    const rule = css.match(new RegExp(`^${selector.replace('.', '\\.')} \\{[^}]*\\}`, 'm'))?.[0] ?? ''
    expect(rule).toContain('inset: var(--sync-warning-offset) 0 0')
  })

  it('sheet panels never grow past the space below the panel', () => {
    for (const file of ['src/shared/ui/sheet.css', 'src/features/trips/create-trip-sheet.css', 'src/features/budget/budget.css', 'src/features/documents/documents.css']) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/max-height:\s*9\ddvh;/)
    }
  })
})
