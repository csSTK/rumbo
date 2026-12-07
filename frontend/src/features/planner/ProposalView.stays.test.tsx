import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { ProposalView } from './ProposalView'
import { run, TRIP } from './testUtil'

async function renderStays(language: 'en' | 'de') {
  const base = run()
  const proposal = {
    ...base.proposal!,
    days: base.proposal!.days.map((d) => ({ ...d, stops: [] })),
    stays: [{ name: 'Sintra', nights: 2, unresolved: false }] as never,
  }
  await renderWithI18n(
    <QueryClientProvider client={new QueryClient()}>
      <ProposalView tripId={TRIP} run={run({ proposal })} canEdit />
    </QueryClientProvider>,
    { language },
  )
}

describe('ProposalView stays', () => {
  it('uses the plural form in en', async () => {
    await renderStays('en')
    expect(screen.getByText('Stay in Sintra: 2 nights')).toBeInTheDocument()
  })
  it('uses the plural form in de', async () => {
    await renderStays('de')
    expect(screen.getByText('Unterkunft in Sintra: 2 Nächte')).toBeInTheDocument()
  })
})

async function renderLodgings(language: 'en' | 'de', lodgings: LodgingFixture[] = []) {
  const base = run()
  const proposal = {
    ...base.proposal!,
    issues: [],
    days: base.proposal!.days.map((d) => ({ ...d, stops: [] })),
    stays: [
      { name: 'Lisbon', place_id: 'p1', unresolved: false, nights: 1, lodgings: lodgings.slice(0, 1) },
      { name: 'Sintra', place_id: 'p2', unresolved: false, nights: 1, lodgings: lodgings.slice(1) },
    ],
  }
  await renderWithI18n(
    <QueryClientProvider client={new QueryClient()}>
      <ProposalView tripId={TRIP} run={run({ proposal })} canEdit />
    </QueryClientProvider>,
    { language },
  )
}

type LodgingFixture = { name: string; place_id: string; longitude: null; latitude: null; first_night: number; last_night: number }

describe('ProposalView lodgings', () => {
  it('shows each lodging under its stay with a night range', async () => {
    await renderLodgings('en', [
      { name: 'Hotel Alfama', place_id: 'h1', longitude: null, latitude: null, first_night: 0, last_night: 2 },
      { name: 'Hotel Sintra', place_id: 'h2', longitude: null, latitude: null, first_night: 0, last_night: 0 },
    ])
    expect(within(screen.getByRole('region', { name: 'Lisbon to Sintra' })).getByText('Hotel Alfama')).toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: 'Sintra to Porto' })).getByText('Hotel Sintra')).toBeInTheDocument()
  })

  it('shows a night range with 1-based numbers in en', async () => {
    await renderLodgings('en', [{ name: 'Hotel Alfama', place_id: 'h1', longitude: null, latitude: null, first_night: 0, last_night: 2 }])
    expect(screen.getByText('Hotel Alfama')).toBeInTheDocument()
    expect(screen.getByText('Night 1–3')).toBeInTheDocument()
  })

  it('shows a single night as one number in de', async () => {
    await renderLodgings('de', [{ name: 'Hotel Sintra', place_id: 'h2', longitude: null, latitude: null, first_night: 0, last_night: 0 }])
    expect(screen.getByText('Hotel Sintra')).toBeInTheDocument()
    expect(screen.getByText('Nacht 1')).toBeInTheDocument()
  })

  it('shows nothing extra for a stay without lodgings', async () => {
    await renderLodgings('en')
    expect(screen.queryByText(/^Night /)).toBeNull()
    expect(screen.getByText('Stay in Lisbon: 1 night')).toBeInTheDocument()
  })
})
