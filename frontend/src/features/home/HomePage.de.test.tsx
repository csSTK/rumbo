import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { HomePage } from './HomePage'

describe('HomePage (de)', () => {
  it('shows the German tagline, greeting and primary action', async () => {
    await renderWithI18n(<HomePage trips={[]} displayName="Ana" onPlanTrip={() => {}} />, { language: 'de' })
    expect(screen.getByRole('heading', { level: 1, name: 'Finde deinen Kurs.' })).toBeInTheDocument()
    expect(screen.getByText('Hallo, Ana')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Neue Reise planen' })).toBeInTheDocument()
    expect(screen.getByText('Noch keine Reisen')).toBeInTheDocument()
  })
})
