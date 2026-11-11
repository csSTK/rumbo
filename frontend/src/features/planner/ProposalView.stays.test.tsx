import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { ProposalView } from './ProposalView'
import { run, TRIP } from './testUtil'

function renderStays(language: 'en' | 'de') {
  const base = run()
  const proposal = {
    ...base.proposal!,
    days: base.proposal!.days.map((d) => ({ ...d, stops: [] })),
    stays: [{ name: 'Sintra', nights: 2, unresolved: false }] as never,
  }
  renderWithI18n(
    <QueryClientProvider client={new QueryClient()}>
      <ProposalView tripId={TRIP} run={run({ proposal })} canEdit />
    </QueryClientProvider>,
    { language },
  )
}

describe('ProposalView stays', () => {
  it('uses the plural form in en', () => {
    renderStays('en')
    expect(screen.getByText('Stay in Sintra: 2 nights')).toBeInTheDocument()
  })
  it('uses the plural form in de', () => {
    renderStays('de')
    expect(screen.getByText('Unterkunft in Sintra: 2 Nächte')).toBeInTheDocument()
  })
})
