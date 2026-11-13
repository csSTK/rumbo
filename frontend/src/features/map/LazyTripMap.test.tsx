import { render, screen, act } from '@testing-library/react'
import { vi } from 'vitest'

function mockChunk(fail: boolean) {
  vi.doMock('./TripMap', () => {
    if (fail) throw new Error('Failed to fetch dynamically imported module')
    return { default: () => <div data-testid="map" /> }
  })
}

async function renderMap(props: { inset?: { bottom: number; left: number } } = {}) {
  const { default: LazyTripMap } = await import('./LazyTripMap')
  return render(<LazyTripMap markers={[]} {...props} />)
}

const logged = () => vi.mocked(console.error).mock.calls.filter((c) => c[0] === 'Map failed to load').length
const online = () => act(() => void window.dispatchEvent(new Event('online')))
function visible(state: 'visible' | 'hidden') {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state)
  act(() => void document.dispatchEvent(new Event('visibilitychange')))
}

describe('LazyTripMap', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => vi.restoreAllMocks())

  it('shows a status text instead of throwing, logs once, and has no button', async () => {
    mockChunk(true)
    await renderMap()
    expect(await screen.findByRole('status')).toHaveTextContent('The map could not be loaded.')
    expect(screen.queryByRole('button')).toBeNull()
    expect(logged()).toBe(1)
  })

  it('pads the text by the inset the host passes', async () => {
    mockChunk(true)
    await renderMap({ inset: { bottom: 300, left: 40 } })
    expect(await screen.findByRole('status')).toHaveStyle({ paddingBottom: '300px', paddingLeft: '40px' })
  })

  it('retries with a fresh import when the browser goes online', async () => {
    mockChunk(true)
    await renderMap()
    await screen.findByRole('status')
    mockChunk(false)
    online()
    expect(await screen.findByTestId('map')).toBeInTheDocument()
  })

  it('retries when the page becomes visible again, not while hidden', async () => {
    mockChunk(true)
    await renderMap()
    await screen.findByRole('status')
    mockChunk(false)
    visible('hidden')
    expect(screen.getByRole('status')).toBeInTheDocument()
    visible('visible')
    expect(await screen.findByTestId('map')).toBeInTheDocument()
  })

  it('re-arms the listeners after a second failure and removes them after success', async () => {
    mockChunk(true)
    await renderMap()
    await screen.findByRole('status')
    online() // still failing
    await screen.findByRole('status')
    expect(logged()).toBe(2)
    mockChunk(false)
    online()
    expect(await screen.findByTestId('map')).toBeInTheDocument()
    online() // no listener left: nothing re-renders, map stays
    expect(screen.getByTestId('map')).toBeInTheDocument()
  })

  it('removes the listeners on unmount', async () => {
    mockChunk(true)
    const { unmount } = await renderMap()
    await screen.findByRole('status')
    const removeWindow = vi.spyOn(window, 'removeEventListener')
    const removeDocument = vi.spyOn(document, 'removeEventListener')
    unmount()
    expect(removeWindow).toHaveBeenCalledWith('online', expect.any(Function))
    expect(removeDocument).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
  })
})
