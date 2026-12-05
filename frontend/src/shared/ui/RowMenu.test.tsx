import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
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

  it('closes on Escape and returns focus to the trigger', async () => {
    setup()
    const trigger = screen.getByRole('button', { name: 'More actions' })
    await userEvent.click(trigger)
    await userEvent.keyboard('{Escape}')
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
})
