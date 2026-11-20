import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '../../shared/i18n'
import { db } from '../../shared/offline/db'
import { BookingForm } from './BookingForm'

const TRIP = '11111111-1111-4111-8111-111111111111'

afterEach(async () => {
  vi.unstubAllGlobals()
  await i18n.changeLanguage('en')
  await db.clearAll()
})

function renderForm(onSubmit: (input: unknown) => void, initial?: Record<string, unknown>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <BookingForm
        tripId={TRIP}
        initial={initial}
        hideStop
        hideTravellers
        onSubmit={onSubmit}
      />
    </QueryClientProvider>,
  )
}

describe('BookingForm ferry details', () => {
  it('shows and submits the ferry route number', async () => {
    const onSubmit = vi.fn()
    renderForm(onSubmit)
    const user = userEvent.setup()

    await user.selectOptions(screen.getByLabelText('Type'), 'ferry')
    await user.type(screen.getByLabelText('Route number'), 'Route 7')
    await user.click(screen.getByRole('button', { name: 'Save booking' }))

    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onSubmit.mock.calls[0][0].details).toEqual({ route_number: 'Route 7' })
  })

  it('limits the ferry route number to 100 characters', async () => {
    renderForm(vi.fn(), { type: 'ferry', details: {} })

    expect(screen.getByLabelText('Route number')).toHaveAttribute('maxLength', '100')
  })

  it('shows the German route number label', async () => {
    await i18n.changeLanguage('de')
    renderForm(vi.fn(), { type: 'ferry', details: {} })

    expect(screen.getByLabelText('Routennummer')).toBeInTheDocument()
  })
})
