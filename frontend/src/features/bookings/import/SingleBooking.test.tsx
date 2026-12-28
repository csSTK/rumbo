import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { renderWithI18n } from '../../../test/renderWithI18n'
import type { Draft } from './api'
import { useLegs } from './LegRow'
import { SingleBooking } from './SingleBooking'

const base: Draft = {
  index: 0, type: 'other', provider: null, confirmation_code: null, starts_at: null, ends_at: null,
  start_location: null, end_location: null, start_place_id: null, end_place_id: null, price_minor: null,
  currency: null, details: {}, trip_id: null, notes: [], confirmed_booking_id: null, dismissed: false,
}

function Harness({ draft }: { draft: Draft }) {
  const legs = useLegs([draft], { tripId: '' })
  return (
    <ul>
      <SingleBooking tripId="" leg={legs.leg(0)} selected onSelectedChange={() => {}} />
    </ul>
  )
}

const show = (over: Partial<Draft>) =>
  renderWithI18n(
    <QueryClientProvider client={new QueryClient()}>
      <Harness draft={{ ...base, ...over }} />
    </QueryClientProvider>,
  )

describe('SingleBooking', () => {
  it('shows a car rental with provider, dates, both places and price', async () => {
    await show({
      type: 'car_rental', provider: 'Sixt', starts_at: '2027-04-03T10:00:00Z', ends_at: '2027-04-08T10:00:00Z', timezone: 'UTC',
      details: { pickup_location: 'Airport', return_location: 'Centre' }, price_minor: 9900, currency: 'EUR',
    })
    expect(screen.getByText('Sixt')).toBeInTheDocument()
    expect(screen.getByText('Car rental')).toBeInTheDocument()
    expect(screen.getByText('Apr 3 – Apr 8, 2027')).toBeInTheDocument()
    expect(screen.getByText('Airport → Centre')).toBeInTheDocument()
    expect(screen.getByText('€99.00')).toBeInTheDocument()
    expect(screen.queryByText(/night/)).toBeNull()
  })

  it.each([
    ['activity', 'Activity'],
    ['other', 'Other'],
    ['accommodation', 'Accommodation'],
  ])('shows a %s without dates, place, provider or price', async (type, label) => {
    await show({ type })
    expect(screen.getAllByText(label)).toHaveLength(1)
    expect(screen.getByText('No dates')).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: `Add ${label}` })).toBeChecked()
    expect(screen.queryByText(/€|night/)).toBeNull()
  })

  it('shows one night for a one-night campsite and the warnings of the import', async () => {
    await show({ type: 'campsite', starts_at: '2027-04-03T12:00:00Z', ends_at: '2027-04-04T10:00:00Z', timezone: 'UTC', notes: ['Bring cash'] })
    expect(screen.getByText(/1 night$/)).toBeInTheDocument()
    expect(screen.getByText('Bring cash')).toBeInTheDocument()
  })
})
