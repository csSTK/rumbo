import { screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { HomePage } from './HomePage'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}))

describe('HomePage (de)', () => {
  it('shows the German tagline, greeting and primary action', async () => {
    await renderWithI18n(<HomePage trips={[]} displayName="Ana" onPlanTrip={() => {}} />, { language: 'de' })
    expect(screen.getByRole('heading', { level: 1, name: 'Finde deinen Kurs.' })).toBeInTheDocument()
    expect(screen.getByText('Hallo, Ana')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Neue Reise planen' })).toBeInTheDocument()
    expect(screen.getByText('Noch keine Reisen')).toBeInTheDocument()
  })

  it('links to Meine Vorlagen', async () => {
    await renderWithI18n(<HomePage trips={[]} displayName={null} onPlanTrip={() => {}} />, { language: 'de' })
    expect(screen.getByRole('link', { name: 'Meine Vorlagen' })).toHaveAttribute('href', '/templates')
  })
})
