import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { queryClient } from '../../shared/api/queryClient'
import { CityExplore } from './CityExplore'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const museum = {
  id: 'poi-1',
  name: 'Gulbenkian',
  longitude: -9.15,
  latitude: 38.73,
  address: 'Av. de Berna',
  country_code: 'PT',
  timezone: 'Europe/Lisbon',
  category: 'museum',
  opening_hours: 'Tu-Su 10:00-18:00',
  details: {},
}

function stubApi(pois: unknown[] = [museum]) {
  const urls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      urls.push(url)
      return Promise.resolve(Response.json(pois))
    }),
  )
  return urls
}

function setOnline(online: boolean) {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online)
  act(() => void window.dispatchEvent(new Event(online ? 'online' : 'offline')))
}

function renderExplore(props: Partial<React.ComponentProps<typeof CityExplore>> = {}) {
  const onAdd = vi.fn()
  const onAddToVote = vi.fn()
  const onMarkers = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <CityExplore
        near={[-9.14, 38.72]}
        canEdit
        onAdd={onAdd}
        onAddToVote={onAddToVote}
        onMarkers={onMarkers}
        {...props}
      />
    </QueryClientProvider>,
  )
  return { onAdd, onAddToVote, onMarkers }
}

describe('CityExplore', () => {
  it('shows the six city chips and no road-trip chips', () => {
    stubApi()
    renderExplore()
    for (const name of ['Sights', 'Museums', 'Food', 'Cafes', 'Bars', 'Parks']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument()
    }
    for (const name of ['Campsites', 'Fuel', 'Chargers']) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
    }
    expect(screen.getByRole('heading', { name: 'Explore nearby' })).toBeInTheDocument()
  })

  it('lists results around the anchor and draws them as map markers', async () => {
    const urls = stubApi()
    const { onMarkers } = renderExplore()
    await userEvent.click(screen.getByRole('button', { name: 'Museums' }))
    await waitFor(() => expect(urls).toContain('/api/places/nearby?near=-9.14%2C38.72&category=museum&radius_km=1.5'))
    expect(await screen.findByRole('button', { name: 'Add Gulbenkian as stop' })).toBeInTheDocument()
    await waitFor(() =>
      expect(onMarkers).toHaveBeenLastCalledWith([expect.objectContaining({ id: 'poi-1', poi: true })]),
    )
  })

  it('sends the anchor bbox and refetches for a different one', async () => {
    const urls = stubApi()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = (bbox: [number, number, number, number] | null) => (
      <QueryClientProvider client={client}>
        <CityExplore near={[-9.14, 38.72]} bbox={bbox} canEdit onAdd={vi.fn()} onMarkers={vi.fn()} />
      </QueryClientProvider>
    )
    const { rerender } = render(view([-9.23, 38.69, -9.09, 38.8]))
    await userEvent.click(screen.getByRole('button', { name: 'Museums' }))
    await waitFor(() =>
      expect(urls).toContain(
        '/api/places/nearby?near=-9.14%2C38.72&category=museum&radius_km=1.5&bbox=-9.23%2C38.69%2C-9.09%2C38.8',
      ),
    )
    rerender(view([-8.7, 41.1, -8.55, 41.19]))
    await waitFor(() => expect(urls.some((u) => u.includes('bbox=-8.7%2C41.1%2C-8.55%2C41.19'))).toBe(true))
    rerender(view(null))
    await waitFor(() => expect(urls.some((u) => !u.includes('bbox'))).toBe(true))
  })

  it('adds the tapped result as a stop with its category', async () => {
    stubApi()
    const { onAdd } = renderExplore()
    await userEvent.click(screen.getByRole('button', { name: 'Museums' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Add Gulbenkian as stop' }))
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ id: 'poi-1' }), 'museum')
    expect(screen.getByRole('status')).toHaveTextContent('Added Gulbenkian.')
  })

  it('scrolls the row of a tapped map marker into view without moving focus', async () => {
    stubApi()
    const scrollIntoView = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView })
    const { onMarkers } = renderExplore()
    await userEvent.click(screen.getByRole('button', { name: 'Museums' }))
    const addButton = await screen.findByRole('button', { name: 'Add Gulbenkian as stop' })
    await waitFor(() => expect(onMarkers).toHaveBeenLastCalledWith([expect.objectContaining({ id: 'poi-1' })]))
    const marker = onMarkers.mock.lastCall?.[0][0]
    act(() => marker.onSelect())
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', behavior: 'smooth' })
    expect(scrollIntoView.mock.instances[0]).toBe(addButton.closest('li'))
    expect(document.activeElement).not.toBe(addButton)
    delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView
  })

  it('scrolls the marker row without smooth motion when reduced motion is preferred', async () => {
    stubApi()
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }))
    const scrollIntoView = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView })
    const { onMarkers } = renderExplore()
    await userEvent.click(screen.getByRole('button', { name: 'Museums' }))
    await screen.findByRole('button', { name: 'Add Gulbenkian as stop' })
    await waitFor(() => expect(onMarkers).toHaveBeenLastCalledWith([expect.objectContaining({ id: 'poi-1' })]))
    act(() => onMarkers.mock.lastCall?.[0][0].onSelect())
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', behavior: 'auto' })
    delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView
  })

  it('collects a result for a vote', async () => {
    stubApi()
    const { onAddToVote } = renderExplore()
    await userEvent.click(screen.getByRole('button', { name: 'Museums' }))
    await userEvent.click(await screen.findByRole('button', { name: 'More actions for Gulbenkian' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Add to vote' }))
    expect(onAddToVote).toHaveBeenCalledWith(expect.objectContaining({ id: 'poi-1' }))
  })

  it('gives each result one add button and a menu with Save to wishlist and Add to vote', async () => {
    stubApi()
    const onSaveToWishlist = vi.fn()
    renderExplore({ onSaveToWishlist })
    await userEvent.click(screen.getByRole('button', { name: 'Museums' }))
    await screen.findByRole('button', { name: 'Add Gulbenkian as stop' })
    expect(screen.queryByRole('button', { name: /^(?:Save (.+ )?to wishlist|Add to vote)$/ })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'More actions for Gulbenkian' }))
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Save to wishlist', 'Add to vote'])
    await userEvent.click(screen.getByRole('menuitem', { name: 'Save to wishlist' }))
    expect(onSaveToWishlist).toHaveBeenCalledWith(expect.objectContaining({ id: 'poi-1' }))
  })

  it('shows no status when a save resolves after the chips changed', async () => {
    stubApi()
    let resolve: (v: 'saved') => void = () => {}
    renderExplore({ onSaveToWishlist: () => new Promise<'saved'>((r) => (resolve = r)) })
    await userEvent.click(screen.getByRole('button', { name: 'Museums' }))
    await userEvent.click(await screen.findByRole('button', { name: 'More actions for Gulbenkian' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Save to wishlist' }))
    await userEvent.click(screen.getByRole('button', { name: 'Parks' }))
    resolve('saved')
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByText(/wishlist/)).not.toBeInTheDocument()
  })

  it('says already on the wishlist for a duplicate and shows a translated error for a failure', async () => {
    stubApi()
    const onSaveToWishlist = vi.fn().mockResolvedValueOnce('already').mockRejectedValueOnce(new Error('x'))
    renderExplore({ onSaveToWishlist })
    await userEvent.click(screen.getByRole('button', { name: 'Museums' }))
    await userEvent.click(await screen.findByRole('button', { name: 'More actions for Gulbenkian' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Save to wishlist' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Gulbenkian is already on the wishlist.')
    await userEvent.click(screen.getByRole('button', { name: 'More actions for Gulbenkian' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Save to wishlist' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save Gulbenkian to the wishlist.')
    await userEvent.click(screen.getByRole('button', { name: 'Museums' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shows an added result as added and does not add it twice', async () => {
    stubApi()
    const { onAdd } = renderExplore()
    await userEvent.click(screen.getByRole('button', { name: 'Museums' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Add Gulbenkian as stop' }))
    const added = screen.getByRole('button', { name: 'Gulbenkian is added' })
    expect(added).toBeDisabled()
    await userEvent.click(added)
    expect(onAdd).toHaveBeenCalledTimes(1)
  })

  it('shows results without add buttons to a viewer', async () => {
    stubApi()
    renderExplore({ canEdit: false })
    await userEvent.click(screen.getByRole('button', { name: 'Museums' }))
    expect(await screen.findByText('Gulbenkian')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Add Gulbenkian as stop$/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'More actions for Gulbenkian' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Save to wishlist' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Add to vote' })).not.toBeInTheDocument()
  })

  it('disables the chips and shows the hint offline', () => {
    stubApi()
    setOnline(false)
    renderExplore()
    expect(screen.getByRole('button', { name: 'Museums' })).toBeDisabled()
    expect(screen.getByText('Searching places needs a connection.')).toBeInTheDocument()
  })

  it('asks for a stop or destination when there is no anchor', () => {
    stubApi()
    renderExplore({ near: null })
    expect(screen.getByText('Add a stop or set a destination to explore nearby.')).toBeInTheDocument()
  })

  it('clears the map markers on unmount', () => {
    stubApi()
    const client = new QueryClient()
    const onMarkers = vi.fn()
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <CityExplore near={null} canEdit onAdd={vi.fn()} onMarkers={onMarkers} />
      </QueryClientProvider>,
    )
    unmount()
    expect(onMarkers).toHaveBeenLastCalledWith([])
  })

  it('shows the busy message on a 429 with one fetch only, using the app retry policy', async () => {
    const urls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        urls.push(url)
        return Promise.resolve(Response.json({ code: 'rate_limited', message: 'busy' }, { status: 429 }))
      }),
    )
    const retry = queryClient.getDefaultOptions().queries?.retry
    const client = new QueryClient({ defaultOptions: { queries: { retry, retryDelay: 1 } } })
    render(
      <QueryClientProvider client={client}>
        <CityExplore near={[-9.14, 38.72]} canEdit onAdd={vi.fn()} onMarkers={vi.fn()} />
      </QueryClientProvider>,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Museums' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many searches. Try again in a minute.')
    await new Promise((r) => setTimeout(r, 50))
    expect(urls).toHaveLength(1)
  })
})

describe('CityExplore chip debounce', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('sends one request for a quick burst of chip toggles and shows the pressed chips at once', async () => {
    vi.useFakeTimers()
    const urls = stubApi()
    renderExplore()
    const museums = screen.getByRole('button', { name: 'Museums' })
    const food = screen.getByRole('button', { name: 'Food' })
    fireEvent.click(museums)
    fireEvent.click(food)
    expect(food).toHaveAttribute('aria-pressed', 'true')
    await act(() => vi.advanceTimersByTimeAsync(1000))
    vi.useRealTimers()
    await waitFor(() => expect(urls).toHaveLength(1))
    expect(urls[0]).toBe('/api/places/nearby?near=-9.14%2C38.72&category=museum&category=food&radius_km=1.5')
  })
})

describe('CityExplore loading and retry', () => {
  it('shows a spinner while searching', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})))
    renderExplore()
    await userEvent.click(screen.getByRole('button', { name: 'Museums' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Loading…')
  })

  it('refetches when Retry is pressed after a failure', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ detail: 'POI search failed' }, { status: 502 }))
      .mockResolvedValue(Response.json([museum]))
    vi.stubGlobal('fetch', fetchMock)
    renderExplore()
    await userEvent.click(screen.getByRole('button', { name: 'Museums' }))
    await screen.findByRole('alert')
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('button', { name: 'Add Gulbenkian as stop' })).toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
