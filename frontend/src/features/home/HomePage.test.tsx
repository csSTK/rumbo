import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { HomePage } from './HomePage'

describe('HomePage', () => {
  it('shows the tagline as the main heading', () => {
    render(<HomePage />)
    expect(screen.getByRole('heading', { level: 1, name: 'Find your course.' })).toBeInTheDocument()
  })

  it('shows the subline', () => {
    render(<HomePage />)
    expect(
      screen.getByText('Plan road trips and backpacking trips together, offline-ready.'),
    ).toBeInTheDocument()
  })
})
