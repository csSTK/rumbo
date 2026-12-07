import { screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { TabBar } from './TabBar'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}))

describe('TabBar (de)', () => {
  it('shows German tab labels', async () => {
    await renderWithI18n(<TabBar tripId="t1" active="plan" onSheetTab={() => {}} />, { language: 'de' })
    const nav = screen.getByRole('navigation', { name: 'Reise' })
    expect([...nav.querySelectorAll('a, button')].map((el) => el.textContent)).toEqual([
      'Plan',
      'Karte',
      'Budget',
      'Buchungen',
    ])
  })
})
