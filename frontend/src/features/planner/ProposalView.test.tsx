import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { ProposalView } from './ProposalView'
import { run, TRIP } from './testUtil'

function renderView(planner = run()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ProposalView tripId={TRIP} run={planner} canEdit />
    </QueryClientProvider>,
  )
}

function oneDay() {
  const base = run()
  return run({ proposal: { ...base.proposal!, days: [base.proposal!.days[0]], issues: [] } })
}

describe('ProposalView apply actions', () => {
  it('shows one Apply action for a one-day proposal', () => {
    renderView(oneDay())
    const applyButtons = screen.getAllByRole('button', { name: /^Apply/ })
    expect(applyButtons).toHaveLength(1)
    expect(applyButtons[0]).toHaveTextContent('Apply all')
    expect(screen.queryByRole('button', { name: 'Apply day 1' })).toBeNull()
  })

  it('keeps a per-day Apply next to Apply all for a multi-day proposal', () => {
    renderView()
    expect(screen.getByRole('button', { name: 'Apply day 1' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Apply day 2' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Apply all' })).toBeDisabled()
  })
})
