import { screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { TripRail } from './TripRail'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, params, ...rest }: { children: React.ReactNode; to: string; params?: Record<string, string> }) => (
    <a href={to.replace('$tripId', params?.tripId ?? '')} {...rest}>
      {children}
    </a>
  ),
  useRouterState: ({ select }: { select: (s: { location: { pathname: string } }) => string }) =>
    select({ location: { pathname: '/trips/t1' } }),
}))

afterEach(() => vi.unstubAllGlobals())

describe('TripRail (de)', () => {
  it('shows German labels', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }))
    await renderWithI18n(<TripRail tripId="t1" />, { language: 'de' })
    const nav = screen.getByRole('navigation', { name: 'Reisebereiche' })
    expect([...nav.querySelectorAll('a')].map((el) => el.textContent)).toEqual([
      'Alle Reisen',
      'Plan',
      'Heute',
      'Buchungen',
      'Budget',
      'Packliste',
      'Merkliste',
      'Story',
    ])
  })
})
