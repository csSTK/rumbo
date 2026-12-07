import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { AsyncListState } from './AsyncListState'

describe('AsyncListState', () => {
  it('shows a loading status while loading', async () => {
    await renderWithI18n(<AsyncListState loading error={null} onRetry={vi.fn()} />)
    expect(screen.getByRole('status')).toHaveTextContent('Loading…')
  })

  it('renders nothing when idle', async () => {
    const { container } = await renderWithI18n(<AsyncListState loading={false} error={null} onRetry={vi.fn()} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('shows the error with a Retry button that calls onRetry', async () => {
    const onRetry = vi.fn()
    await renderWithI18n(<AsyncListState loading={false} error="Could not load." onRetry={onRetry} />)
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load.')
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onRetry).toHaveBeenCalledOnce()
  })

  it('shows German texts', async () => {
    await renderWithI18n(<AsyncListState loading={false} error="Fehler" onRetry={vi.fn()} />, { language: 'de' })
    expect(screen.getByRole('button', { name: 'Erneut versuchen' })).toBeInTheDocument()
  })
})
