import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import type { PlannerRun } from './api'
import { PlannerSheet } from './PlannerSheet'
import { run, TRIP } from './testUtil'

async function renderSheet(runs: PlannerRun[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return renderWithI18n(
    <QueryClientProvider client={client}>
      <PlannerSheet tripId={TRIP} runs={runs} canDraft canEdit onClose={() => {}} onPreview={() => {}} />
    </QueryClientProvider>,
    { language: 'de' },
  )
}

describe('PlannerSheet in German', () => {
  it('shows German labels around the form and a proposal', async () => {
    await renderSheet([run()])
    expect(screen.getByRole('heading', { name: 'KI-Entwurf' })).toBeInTheDocument()
    expect(screen.getByLabelText('Wie soll die Reise aussehen?')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reise entwerfen' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Tag 1 übernehmen' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Alle übernehmen' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Entwurf verwerfen' })).toBeInTheDocument()
    expect(screen.getByText('Auf der Karte nicht gefunden')).toBeInTheDocument()
    expect(screen.getByText('Sehenswürdigkeit · 2 Std.')).toBeInTheDocument()
  })

  it('pluralises the stay lines', async () => {
    const base = run()
    await renderSheet([
      run({
        proposal: {
          ...base.proposal!,
          stays: [{ name: 'Lissabon', nights: 1, unresolved: false }, { name: 'Porto', nights: 1, unresolved: false }] as never,
        },
      }),
    ])
    expect(screen.getByText('Unterkunft in Lissabon: 1 Nacht')).toBeInTheDocument()
    expect(screen.queryByText(/Nächte/)).not.toBeInTheDocument()
  })
})
