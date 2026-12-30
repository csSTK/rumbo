import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RowMenu } from './RowMenu'

function setup() {
  const onA = vi.fn()
  const onB = vi.fn()
  render(
    <>
      <RowMenu
        label="More actions"
        items={[
          { key: 'a', label: 'Action A', onSelect: onA },
          { key: 'b', label: 'Action B', onSelect: onB },
        ]}
      />
      <button>outside</button>
    </>,
  )
  return { onA, onB }
}

describe('RowMenu', () => {
  it('opens on the trigger and runs the chosen item, then closes', async () => {
    const { onB } = setup()
    const trigger = screen.getByRole('button', { name: 'More actions' })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    await userEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    await userEvent.click(screen.getByRole('menuitem', { name: 'Action B' }))
    expect(onB).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('focuses the first item only once the menu has flipped, so the list does not scroll to where it was', async () => {
    // No room below: the trigger sits at the bottom of the viewport.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const list = this.getAttribute('role') === 'menu'
      const top = window.innerHeight - 44
      return { top, bottom: list ? top + 100 : window.innerHeight, height: list ? 100 : 44 } as DOMRect
    })
    setup()
    const classAtFocus: string[] = []
    const onFocus = (e: FocusEvent) => {
      const menu = (e.target as HTMLElement).closest('[role="menu"]')
      if (menu) classAtFocus.push(menu.className)
    }
    document.addEventListener('focusin', onFocus)
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
    document.removeEventListener('focusin', onFocus)
    expect(classAtFocus).toEqual(['row-menu__list row-menu__list--up'])
    vi.restoreAllMocks()
  })

  it('closes on Escape and returns focus to the trigger', async () => {
    setup()
    const trigger = screen.getByRole('button', { name: 'More actions' })
    await userEvent.click(trigger)
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it('returns focus to the trigger after a pick by click and by Enter', async () => {
    setup()
    const trigger = screen.getByRole('button', { name: 'More actions' })
    await userEvent.click(trigger)
    await userEvent.click(screen.getByRole('menuitem', { name: 'Action A' }))
    expect(trigger).toHaveFocus()
    await userEvent.click(trigger)
    await userEvent.keyboard('{ArrowDown}{Enter}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it('keeps focus where the picked action moved it on purpose', async () => {
    const onSelect = vi.fn(() => screen.getByRole('button', { name: 'outside' }).focus())
    render(
      <>
        <RowMenu label="More actions" items={[{ key: 'a', label: 'Action A', onSelect }]} />
        <button>outside</button>
      </>,
    )
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Action A' }))
    expect(screen.getByRole('button', { name: 'outside' })).toHaveFocus()
  })

  it('puts focus on the trigger when a trigger click closes the menu', async () => {
    setup()
    const trigger = screen.getByRole('button', { name: 'More actions' })
    await userEvent.click(trigger)
    await userEvent.click(trigger)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it('moves between items with the arrow keys and closes on an outside press', async () => {
    setup()
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
    expect(screen.getByRole('menuitem', { name: 'Action A' })).toHaveFocus()
    await userEvent.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Action B' })).toHaveFocus()
    await userEvent.click(screen.getByRole('button', { name: 'outside' }))
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('closes when focus tabs out of the menu', async () => {
    setup()
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
    await userEvent.tab()
    expect(screen.getByRole('menuitem', { name: 'Action B' })).toHaveFocus()
    expect(screen.getByRole('menu')).toBeInTheDocument()
    await userEvent.tab()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('closes on Shift+Tab out of the menu', async () => {
    setup()
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
    await userEvent.tab({ shift: true })
    expect(screen.getByRole('button', { name: 'More actions' })).toHaveFocus()
    expect(screen.getByRole('menu')).toBeInTheDocument()
    await userEvent.tab({ shift: true })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('prevents mousedown inside while open so a press never blurs, and the pick still runs', async () => {
    const { onB } = setup()
    const trigger = screen.getByRole('button', { name: 'More actions' })
    expect(fireEvent.mouseDown(trigger)).toBe(true)
    await userEvent.click(trigger)
    expect(fireEvent.mouseDown(trigger)).toBe(false)
    const itemB = screen.getByRole('menuitem', { name: 'Action B' })
    expect(fireEvent.mouseDown(itemB)).toBe(false)
    expect(screen.getByRole('menu')).toBeInTheDocument()
    fireEvent.click(itemB)
    expect(onB).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('closes when focus leaves to nothing without a press inside', async () => {
    setup()
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
    fireEvent.blur(screen.getByRole('menuitem', { name: 'Action A' }), { relatedTarget: null })
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('stays open when focus moves between items and back to the trigger', async () => {
    setup()
    const trigger = screen.getByRole('button', { name: 'More actions' })
    await userEvent.click(trigger)
    await userEvent.keyboard('{ArrowDown}')
    screen.getByRole('menuitem', { name: 'Action A' }).focus()
    expect(screen.getByRole('menu')).toBeInTheDocument()
    trigger.focus()
    expect(screen.getByRole('menu')).toBeInTheDocument()
  })
})

describe('RowMenu placement', () => {
  const spies: Array<{ mockRestore: () => void }> = []
  afterEach(() => {
    spies.forEach((s) => s.mockRestore())
    spies.length = 0
  })

  function rect(top: number, bottom: number): DOMRect {
    return { top, bottom, left: 0, right: 0, width: 0, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }
  }

  function mockRects(triggerBottom: number, containerBottom: number) {
    const orig = Element.prototype.getBoundingClientRect
    spies.push(
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
        if (this.classList.contains('row-menu__trigger')) return rect(triggerBottom - 44, triggerBottom)
        if (this.classList.contains('row-menu__list')) return rect(0, 100)
        if (this.classList.contains('scroller')) return rect(0, containerBottom)
        return orig.call(this)
      }),
    )
  }

  function renderInScroller() {
    render(
      <div className="scroller" style={{ overflowY: 'auto' }}>
        <RowMenu label="More actions" items={[{ key: 'a', label: 'Action A', onSelect: vi.fn() }]} />
      </div>,
    )
  }

  it('opens upward when the scroll container leaves too little room below', async () => {
    mockRects(300, 330)
    renderInScroller()
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
    expect(screen.getByRole('menu')).toHaveClass('row-menu__list--up')
  })

  it('opens downward when there is enough room below', async () => {
    mockRects(100, 500)
    renderInScroller()
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
    expect(screen.getByRole('menu')).not.toHaveClass('row-menu__list--up')
  })

  function mockLive(state: { triggerBottom: number; containerBottom: number; listHeight: number }) {
    const orig = Element.prototype.getBoundingClientRect
    spies.push(
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
        if (this.classList.contains('row-menu__trigger')) return rect(state.triggerBottom - 44, state.triggerBottom)
        if (this.classList.contains('row-menu__list')) return rect(0, state.listHeight)
        if (this.classList.contains('scroller')) return rect(0, state.containerBottom)
        return orig.call(this)
      }),
    )
  }

  it('bounds the list by the room on the roomier side and lets it scroll inside', async () => {
    // 200 px above the trigger, 30 px below, list is 400 px tall: it opens upward and is capped at the room above.
    mockLive({ triggerBottom: 244, containerBottom: 274, listHeight: 400 })
    renderInScroller()
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
    const menu = screen.getByRole('menu')
    expect(menu).toHaveClass('row-menu__list--up')
    expect(menu.style.getPropertyValue('--row-menu-room')).toBe('200px')
  })

  it('sets no room cap when the list fits', async () => {
    mockLive({ triggerBottom: 100, containerBottom: 500, listHeight: 100 })
    renderInScroller()
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
    expect(screen.getByRole('menu').style.getPropertyValue('--row-menu-room')).toBe('')
  })

  it('re-measures when the container scrolls while open', async () => {
    const state = { triggerBottom: 100, containerBottom: 500, listHeight: 100 }
    mockLive(state)
    renderInScroller()
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
    expect(screen.getByRole('menu')).not.toHaveClass('row-menu__list--up')
    state.triggerBottom = 480
    fireEvent.scroll(document.querySelector('.scroller') as HTMLElement)
    await waitFor(() => expect(screen.getByRole('menu')).toHaveClass('row-menu__list--up'))
  })

  it('re-measures when the window resizes while open', async () => {
    const state = { triggerBottom: 100, containerBottom: 500, listHeight: 100 }
    mockLive(state)
    renderInScroller()
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
    state.containerBottom = 130
    state.triggerBottom = 120
    fireEvent(window, new Event('resize'))
    await waitFor(() => expect(screen.getByRole('menu')).toHaveClass('row-menu__list--up'))
  })

  it('stops listening for resize once closed', async () => {
    const remove = vi.spyOn(window, 'removeEventListener')
    spies.push(remove)
    mockLive({ triggerBottom: 100, containerBottom: 500, listHeight: 100 })
    renderInScroller()
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
    await userEvent.keyboard('{Escape}')
    expect(remove).toHaveBeenCalledWith('resize', expect.any(Function))
  })

  it('does not treat an overflow:hidden ancestor as the scroll container', async () => {
    // The hidden card ends 30 px below the trigger, but it is not a scroller: the room is the viewport.
    const orig = Element.prototype.getBoundingClientRect
    spies.push(
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
        if (this.classList.contains('row-menu__trigger')) return rect(256, 300)
        if (this.classList.contains('row-menu__list')) return rect(0, 100)
        if (this.classList.contains('card')) return rect(0, 330)
        return orig.call(this)
      }),
    )
    render(
      <div className="card" style={{ overflowY: 'hidden' }}>
        <RowMenu label="More actions" items={[{ key: 'a', label: 'Action A', onSelect: vi.fn() }]} />
      </div>,
    )
    await userEvent.click(screen.getByRole('button', { name: 'More actions' }))
    expect(screen.getByRole('menu')).not.toHaveClass('row-menu__list--up')
  })
})
