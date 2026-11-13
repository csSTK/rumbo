import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NewTripSheet } from './NewTripSheet'

// The map chunk cannot be loaded: the sheet must stay usable (real LazyTripMap, only the chunk fails).
vi.mock('../map/TripMap', () => {
  throw new Error('Failed to fetch dynamically imported module')
})

afterEach(() => vi.restoreAllMocks())

describe('NewTripSheet when the map chunk fails to load', () => {
  it('keeps the dialog and shows the map placeholder', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(<QueryClientProvider client={client}><NewTripSheet onClose={vi.fn()} onCreated={vi.fn()} /></QueryClientProvider>)
    expect(screen.getByRole('dialog', { name: 'Where to?' })).toBeInTheDocument()
    expect(await screen.findByRole('status')).toHaveTextContent('The map could not be loaded.')
    expect(screen.queryByText(/something went wrong/i)).toBeNull()
  })
})
