import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TripRail } from './TripRail'

let pathname = '/trips/t1'

vi.mock('@tanstack/react-router', () => ({
  // Router-only props (activeOptions, search, params) are consumed here; the rest reaches the anchor.
  Link: ({
    children,
    to,
    params,
    activeOptions: _activeOptions,
    search: _search,
    ...rest
  }: {
    children: React.ReactNode
    to: string
    params?: Record<string, string>
    activeOptions?: unknown
    search?: unknown
  }) => (
    <a href={to.replace('$tripId', params?.tripId ?? '')} {...rest}>
      {children}
    </a>
  ),
  useRouterState: ({ select }: { select: (s: { location: { pathname: string } }) => string }) =>
    select({ location: { pathname } }),
}))

afterEach(() => {
  vi.unstubAllGlobals()
  // Restores the console.error spy of the unknown-prop test.
  vi.restoreAllMocks()
  pathname = '/trips/t1'
})

function stubDesktop(desktop: boolean) {
  vi.stubGlobal('matchMedia', () => ({
    matches: desktop,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
}

describe('TripRail', () => {
  it('lists All trips and the seven sections in order with icons and labels', () => {
    stubDesktop(true)
    render(<TripRail tripId="t1" />)
    const nav = screen.getByRole('navigation', { name: 'Trip sections' })
    const links = [...nav.querySelectorAll('a')]
    expect(links.map((el) => el.textContent)).toEqual(['All trips', 'Plan', 'Today', 'Bookings', 'Budget', 'Packing', 'Wishlist', 'Story'])
    expect(links.map((el) => el.getAttribute('href'))).toEqual([
      '/',
      '/trips/t1',
      '/trips/t1/today',
      '/trips/t1/bookings',
      '/trips/t1/budget',
      '/trips/t1/checklist',
      '/trips/t1/wishlist',
      '/trips/t1/story',
    ])
    for (const a of links) expect(a.querySelector('svg')).not.toBeNull()
  })

  it('renders nothing on the phone layout', () => {
    stubDesktop(false)
    render(<TripRail tripId="t1" />)
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument()
  })

  it.each([
    ['/trips/t1', 'Plan'],
    ['/trips/t1/', 'Plan'],
    ['/trips/t1/today', 'Today'],
    ['/trips/t1/bookings', 'Bookings'],
    ['/trips/t1/bookings/new', 'Bookings'],
    ['/trips/t1/bookings/b9', 'Bookings'],
    ['/trips/t1/budget', 'Budget'],
    ['/trips/t1/checklist', 'Packing'],
    ['/trips/t1/wishlist', 'Wishlist'],
    ['/trips/t1/story', 'Story'],
  ])('marks only the item for %s as current', (path, label) => {
    stubDesktop(true)
    pathname = path
    render(<TripRail tripId="t1" />)
    const current = screen.getAllByRole('link').filter((a) => a.getAttribute('aria-current') === 'page')
    expect(current.map((a) => a.textContent)).toEqual([label])
  })

  it('marks no item on sections without a rail item (members)', () => {
    stubDesktop(true)
    pathname = '/trips/t1/members'
    render(<TripRail tripId="t1" />)
    expect(document.querySelector('[aria-current]')).toBeNull()
  })

  it('keeps router-only props off the rendered anchors without unknown-prop warnings', () => {
    stubDesktop(true)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    render(<TripRail tripId="t1" />)
    for (const a of screen.getAllByRole('link')) {
      expect(a.hasAttribute('activeoptions'), a.textContent ?? '').toBe(false)
      expect(a.hasAttribute('search'), a.textContent ?? '').toBe(false)
      expect(a.hasAttribute('params'), a.textContent ?? '').toBe(false)
    }
    expect(error).not.toHaveBeenCalled()
  })

  it('reaches every item by Tab', async () => {
    stubDesktop(true)
    render(<TripRail tripId="t1" />)
    for (const name of ['All trips', 'Plan', 'Today', 'Bookings', 'Budget', 'Packing', 'Wishlist', 'Story']) {
      await userEvent.tab()
      expect(screen.getByRole('link', { name })).toHaveFocus()
    }
  })
})
