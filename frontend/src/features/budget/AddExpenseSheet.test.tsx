import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { AddExpenseSheet } from './AddExpenseSheet'

vi.mock('@tanstack/react-router', () => ({ Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }))

afterEach(() => vi.unstubAllGlobals())

describe('add expense sheet focus', () => {
  it('keeps focus in the field being edited when the parent re-renders with a new onClose', async () => {
    await db.clearAll()
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const ui = (onClose: () => void) => (
      <QueryClientProvider client={client}>
        <AddExpenseSheet tripId="t1" tripCurrency="EUR" onClose={onClose} />
      </QueryClientProvider>
    )
    const { rerender } = render(ui(() => undefined))
    expect(screen.getByLabelText('Amount')).toHaveFocus()
    await userEvent.type(screen.getByLabelText('Note'), 'Din')
    rerender(ui(() => undefined))
    expect(screen.getByLabelText('Note')).toHaveFocus()
  })

  it('still closes on Escape using the latest onClose', async () => {
    await db.clearAll()
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('offline'))))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const first = vi.fn()
    const second = vi.fn()
    const ui = (onClose: () => void) => (
      <QueryClientProvider client={client}>
        <AddExpenseSheet tripId="t1" tripCurrency="EUR" onClose={onClose} />
      </QueryClientProvider>
    )
    const { rerender } = render(ui(first))
    rerender(ui(second))
    await userEvent.keyboard('{Escape}')
    expect(second).toHaveBeenCalledTimes(1)
    expect(first).not.toHaveBeenCalled()
  })
})
