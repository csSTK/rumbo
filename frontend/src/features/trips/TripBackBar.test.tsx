import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { TripBackBar } from './TripBackBar'

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ items: [], unread_count: 4, has_more: false })))
})
afterEach(() => vi.unstubAllGlobals())

describe('TripBackBar', () => {
  it('shows the back link and the bell with the unread count on one row', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    await renderWithI18n(
      <QueryClientProvider client={client}>
        <TripBackBar><a href="/x">Back to trip</a></TripBackBar>
      </QueryClientProvider>,
      { language: 'de' },
    )
    const bell = await screen.findByRole('button', { name: 'Benachrichtigungen, 4 ungelesen' })
    expect(bell.closest('.trip-backbar')).toContainElement(screen.getByRole('link', { name: 'Back to trip' }))
    expect(bell).toHaveClass('notification-bell--inline')
  })
})
