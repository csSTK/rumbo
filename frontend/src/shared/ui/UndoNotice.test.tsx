import { act, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { UNDO_NOTICE_MS, UndoNotice } from './UndoNotice'

afterEach(() => vi.useRealTimers())

describe('UndoNotice', () => {
  it('shows the message with an Undo button that calls onUndo', async () => {
    const onUndo = vi.fn()
    await renderWithI18n(<UndoNotice message="Removed Tent" onUndo={onUndo} onDismiss={vi.fn()} />)
    expect(screen.getByRole('status')).toHaveTextContent('Removed Tent')
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(onUndo).toHaveBeenCalledTimes(1)
  })

  it('dismisses itself after the time is up', async () => {
    vi.useFakeTimers()
    const onDismiss = vi.fn()
    await renderWithI18n(<UndoNotice message="Removed Tent" onUndo={vi.fn()} onDismiss={onDismiss} />)
    act(() => vi.advanceTimersByTime(UNDO_NOTICE_MS - 1))
    expect(onDismiss).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(1))
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })

  it('says Rückgängig in German', async () => {
    await renderWithI18n(<UndoNotice message="Zelt entfernt" onUndo={vi.fn()} onDismiss={vi.fn()} />, { language: 'de' })
    expect(screen.getByRole('button', { name: 'Rückgängig' })).toBeInTheDocument()
  })
})
