import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AddStop } from './AddStop'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const found = {
  id: 'pl1',
  name: 'Camping Alfa',
  longitude: -9,
  latitude: 38,
  address: 'Rua 1',
  country_code: 'PT',
  timezone: null,
  category: null,
}

function setup(onAddToVote?: (p: unknown) => void) {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json([found]))))
  const onPick = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <AddStop near={null} onPick={onPick} onAddToVote={onAddToVote} />
    </QueryClientProvider>,
  )
  return onPick
}

describe('AddStop', () => {
  it('adds a search result to the vote without adding it as a stop', async () => {
    const onAddToVote = vi.fn()
    const onPick = setup(onAddToVote)
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search places' }), 'camp')
    await userEvent.click(await screen.findByRole('button', { name: 'Add Camping Alfa to vote' }))
    expect(onAddToVote).toHaveBeenCalledWith(expect.objectContaining({ id: 'pl1' }))
    expect(onPick).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Add Camping Alfa' })).toBeInTheDocument()
  })

  it('shows no vote action without a handler', async () => {
    setup()
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search places' }), 'camp')
    await screen.findByRole('button', { name: 'Add Camping Alfa' })
    expect(screen.queryByRole('button', { name: /to vote/ })).not.toBeInTheDocument()
  })
})
