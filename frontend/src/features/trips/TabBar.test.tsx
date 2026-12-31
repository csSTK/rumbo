import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TabBar } from './TabBar'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}))

afterEach(() => vi.unstubAllGlobals())

function stubDesktop(desktop: boolean) {
  vi.stubGlobal('matchMedia', () => ({
    matches: desktop,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
}

describe('TabBar', () => {
  it('is a labelled navigation with the four tabs in order', () => {
    render(<TabBar tripId="t1" active="plan" onSheetTab={() => {}} />)
    const nav = screen.getByRole('navigation', { name: 'Trip' })
    const names = [...nav.querySelectorAll('a, button')].map((el) => el.textContent)
    expect(names).toEqual(['Plan', 'Map', 'Budget', 'Bookings'])
  })

  it('marks only the active tab as current', () => {
    render(<TabBar tripId="t1" active="map" onSheetTab={() => {}} />)
    expect(screen.getByRole('button', { name: 'Map' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('button', { name: 'Plan' })).not.toHaveAttribute('aria-current')
    expect(screen.getByRole('link', { name: 'Budget' })).not.toHaveAttribute('aria-current')
  })

  it('marks Budget current on the budget screen and links Plan and Map back to the trip', () => {
    render(<TabBar tripId="t1" active="budget" />)
    expect(screen.getByRole('link', { name: 'Budget' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('link', { name: 'Plan' })).toHaveAttribute('href', '/trips/$tripId')
    expect(screen.getByRole('link', { name: 'Map' })).toHaveAttribute('href', '/trips/$tripId')
    expect(screen.getByRole('link', { name: 'Bookings' })).toHaveAttribute('href', '/trips/$tripId/bookings')
  })

  it('reports Plan and Map so the trip page can toggle the sheet', async () => {
    const onSheetTab = vi.fn()
    render(<TabBar tripId="t1" active="plan" onSheetTab={onSheetTab} />)
    await userEvent.click(screen.getByRole('button', { name: 'Map' }))
    await userEvent.click(screen.getByRole('button', { name: 'Plan' }))
    expect(onSheetTab.mock.calls).toEqual([['map'], ['plan']])
  })

  it('is not rendered in the desktop layout', () => {
    stubDesktop(true)
    render(<TabBar tripId="t1" active="plan" onSheetTab={() => {}} />)
    expect(screen.queryByRole('navigation', { name: 'Trip' })).not.toBeInTheDocument()
  })

  it('marks the document while it is mounted so the update toast clears it', () => {
    const { unmount } = render(<TabBar tripId="t1" active="plan" onSheetTab={() => {}} />)
    expect(document.documentElement).toHaveAttribute('data-has-tab-bar')
    unmount()
    expect(document.documentElement).not.toHaveAttribute('data-has-tab-bar')
  })

  it('does not mark the document in the desktop layout', () => {
    stubDesktop(true)
    render(<TabBar tripId="t1" active="plan" onSheetTab={() => {}} />)
    expect(document.documentElement).not.toHaveAttribute('data-has-tab-bar')
  })
})
