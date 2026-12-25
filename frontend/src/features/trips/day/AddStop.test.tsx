import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../../test/renderWithI18n'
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

function setup(onAddToVote?: (p: unknown) => void, onSaveToWishlist?: (p: unknown) => void) {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json([found]))))
  const onPick = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <AddStop near={null} onPick={onPick} onAddToVote={onAddToVote} onSaveToWishlist={onSaveToWishlist} />
    </QueryClientProvider>,
  )
  return onPick
}

describe('AddStop bbox', () => {
  it('sends the anchor bbox with the search and omits it when there is none', async () => {
    const fetchMock = vi.fn((_url: string) => Promise.resolve(Response.json([found])))
    vi.stubGlobal('fetch', fetchMock)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = (bbox: [number, number, number, number] | null) => (
      <QueryClientProvider client={client}>
        <AddStop near={[12.57, 55.68]} bbox={bbox} onPick={vi.fn()} />
      </QueryClientProvider>
    )
    const { rerender } = render(view([12.45, 55.6, 12.7, 55.75]))
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search places' }), 'zoo')
    await vi.waitFor(() => {
      const urls = fetchMock.mock.calls.map((c) => String(c[0]))
      expect(urls.some((u) => new URL(u, 'http://x').searchParams.get('bbox') === '12.45,55.6,12.7,55.75')).toBe(true)
    })
    rerender(view(null))
    await vi.waitFor(() => {
      const last = String(fetchMock.mock.calls[fetchMock.mock.calls.length - 1][0])
      expect(last).not.toContain('bbox')
    })
  })
})

describe('AddStop', () => {
  it('adds a search result to the vote without adding it as a stop', async () => {
    const onAddToVote = vi.fn()
    const onPick = setup(onAddToVote)
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search places' }), 'camp')
    await userEvent.click(await screen.findByRole('button', { name: 'More actions for Camping Alfa' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Add to vote' }))
    expect(onAddToVote).toHaveBeenCalledWith(expect.objectContaining({ id: 'pl1' }))
    expect(onPick).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Add Camping Alfa' })).toBeInTheDocument()
  })

  it('gives each result one add button and a menu with Save to wishlist and Add to vote', async () => {
    const onSaveToWishlist = vi.fn()
    setup(vi.fn(), onSaveToWishlist)
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search places' }), 'camp')
    await screen.findByRole('button', { name: 'Add Camping Alfa' })
    expect(screen.queryByRole('button', { name: /^Save (.+ )?to wishlist$/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add to vote' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'More actions for Camping Alfa' }))
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Save to wishlist', 'Add to vote'])
    await userEvent.click(screen.getByRole('menuitem', { name: 'Save to wishlist' }))
    expect(onSaveToWishlist).toHaveBeenCalledWith(expect.objectContaining({ id: 'pl1' }))
  })

  async function saveVia(save: () => Promise<'saved' | 'already'>) {
    setup(undefined, save)
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search places' }), 'camp')
    await userEvent.click(await screen.findByRole('button', { name: 'More actions for Camping Alfa' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Save to wishlist' }))
  }

  it('confirms a saved place and clears the status when the search text changes', async () => {
    await saveVia(() => Promise.resolve('saved'))
    expect(await screen.findByRole('status')).toHaveTextContent('Camping Alfa saved to the wishlist.')
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search places' }), 'x')
    expect(screen.queryByText('Camping Alfa saved to the wishlist.')).not.toBeInTheDocument()
  })

  it('says the place is already on the wishlist for a duplicate', async () => {
    await saveVia(() => Promise.resolve('already'))
    expect(await screen.findByRole('status')).toHaveTextContent('Camping Alfa is already on the wishlist.')
    expect(screen.queryByText(/saved to the wishlist/)).not.toBeInTheDocument()
  })

  it('shows a translated error when saving to the wishlist fails', async () => {
    await saveVia(() => Promise.reject(new Error('transaction aborted')))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Could not save Camping Alfa to the wishlist.')
    expect(alert).not.toHaveTextContent('transaction aborted')
    expect(screen.queryByText(/saved to the wishlist/)).not.toBeInTheDocument()
  })

  it('shows an added result as added and does not add it twice', async () => {
    const onPick = setup()
    const box = screen.getByRole('searchbox', { name: 'Search places' })
    await userEvent.type(box, 'camp')
    await userEvent.click(await screen.findByRole('button', { name: 'Add Camping Alfa' }))
    await userEvent.type(box, 'ing')
    const added = await screen.findByRole('button', { name: 'Added Camping Alfa' })
    expect(added).toBeDisabled()
    await userEvent.click(added)
    expect(onPick).toHaveBeenCalledTimes(1)
  })

  it('does not mark a place as added when the write fails', async () => {
    const onPick = setup()
    onPick.mockResolvedValue(false)
    const box = screen.getByRole('searchbox', { name: 'Search places' })
    await userEvent.type(box, 'camp')
    await userEvent.click(await screen.findByRole('button', { name: 'Add Camping Alfa' }))
    await vi.waitFor(() => expect(onPick).toHaveBeenCalledTimes(1))
    expect(box).toHaveValue('camp')
    expect(screen.getByRole('button', { name: 'Add Camping Alfa' })).toBeEnabled()
  })

  it('disables a result while its add is pending, ignores a second tap and re-enables it after a failure', async () => {
    const onPick = setup()
    let finish: (ok: boolean) => void = () => {}
    onPick.mockReturnValue(new Promise<boolean>((resolve) => (finish = resolve)))
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search places' }), 'camp')
    const button = await screen.findByRole('button', { name: 'Add Camping Alfa' })
    await userEvent.click(button)
    expect(button).toBeDisabled()
    await userEvent.click(button)
    expect(onPick).toHaveBeenCalledTimes(1)
    finish(false)
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Add Camping Alfa' })).toBeEnabled())
  })

  it('shows the failure text next to the field when the add fails', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json([found]))))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <AddStop near={null} onPick={() => false} failedText="Could not save" />
      </QueryClientProvider>,
    )
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search places' }), 'camp')
    await userEvent.click(await screen.findByRole('button', { name: 'Add Camping Alfa' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save')
  })

  it('follows the day\'s places when given, so a removed place can be added again', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json([found]))))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = (ids: ReadonlySet<string>) => (
      <QueryClientProvider client={client}>
        <AddStop near={null} onPick={vi.fn()} addedIds={ids} />
      </QueryClientProvider>
    )
    const { rerender } = render(view(new Set(['pl1'])))
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search places' }), 'camp')
    expect(await screen.findByRole('button', { name: 'Added Camping Alfa' })).toBeDisabled()
    rerender(view(new Set()))
    expect(screen.getByRole('button', { name: 'Add Camping Alfa' })).toBeEnabled()
  })

  it('shows a not-set-up message when place search is not configured (503)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          Response.json({ code: 'unavailable', message: 'Place search unavailable' }, { status: 503 }),
        ),
      ),
    )
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <AddStop near={null} onPick={vi.fn()} />
      </QueryClientProvider>,
    )
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search places' }), 'camp')
    expect(await screen.findByRole('alert')).toHaveTextContent('Place search is not set up')
    expect(screen.queryByText('Place search failed.')).not.toBeInTheDocument()
  })

  it('shows the generic failure message for a provider error (502)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(Response.json({ code: 'bad_gateway', message: 'Place search failed' }, { status: 502 })),
      ),
    )
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <AddStop near={null} onPick={vi.fn()} />
      </QueryClientProvider>,
    )
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search places' }), 'camp')
    expect(await screen.findByRole('alert')).toHaveTextContent('Place search failed.')
  })

  it('shows no vote action or row menu without handlers', async () => {
    setup()
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search places' }), 'camp')
    await screen.findByRole('button', { name: 'Add Camping Alfa' })
    expect(screen.queryByRole('button', { name: 'Add to vote' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'More actions for Camping Alfa' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Add to vote' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Save to wishlist' })).not.toBeInTheDocument()
  })
})

describe('AddStop errors', () => {
  async function failWith(response: Response | Error, language: 'en' | 'de' = 'en') {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => (response instanceof Error ? Promise.reject(response) : Promise.resolve(response))),
    )
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    await renderWithI18n(
      <QueryClientProvider client={client}>
        <AddStop near={null} onPick={vi.fn()} />
      </QueryClientProvider>,
      { language },
    )
  }

  it('asks the user to try again in a minute when the search is rate limited (429)', async () => {
    await failWith(Response.json({ code: 'rate_limited', message: 'Too many place searches' }, { status: 429 }))
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search places' }), 'camp')
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many searches. Try again in a minute.')
    expect(screen.queryByText('Place search failed.')).not.toBeInTheDocument()
  })

  it('explains that the search cannot be used (422)', async () => {
    await failWith(Response.json({ code: 'validation_error', message: 'bbox: invalid value' }, { status: 422 }))
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search places' }), 'camp')
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "This search can't be used. Try different words.",
    )
  })

  it('shows the connection message when the request never reaches the server', async () => {
    await failWith(new TypeError('Failed to fetch'))
    await userEvent.type(screen.getByRole('searchbox', { name: 'Search places' }), 'camp')
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not reach the server. Check your connection and try again.',
    )
  })

  it('shows the rate limit message in German (du-form)', async () => {
    await failWith(Response.json({ code: 'rate_limited', message: 'Too many place searches' }, { status: 429 }), 'de')
    await userEvent.type(screen.getByRole('searchbox', { name: 'Orte suchen' }), 'camp')
    expect(await screen.findByRole('alert')).toHaveTextContent('Zu viele Suchen. Versuch es in einer Minute nochmal.')
  })
})
