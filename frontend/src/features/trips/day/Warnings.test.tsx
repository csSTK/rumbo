import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import type { Issue } from '../api'
import { Warnings } from './Warnings'

describe('Warnings', () => {
  it('renders a weather warning with its own suggested fix', async () => {
    const issue: Issue = {
      severity: 'warning', day_id: 'd1', stop_id: null, code: 'weather',
      message: 'Heavy rain expected in Porto.',
    }
    render(<Warnings issues={[issue]} />)
    await userEvent.click(screen.getByRole('button', { name: 'Warning: Heavy rain expected in Porto.' }))
    expect(screen.getByRole('region', { name: 'Warning details' })).toHaveTextContent(/forecast/i)
    expect(screen.getByText(/Suggested fix: (?!Review this part)/)).toBeInTheDocument()
  })
})
