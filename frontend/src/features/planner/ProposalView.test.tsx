import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { ProposalView } from './ProposalView'
import * as api from './api'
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

describe('ProposalView with stays', () => {
  function withStays() {
    const base = run({ applied_days: [] })
    return run({
      applied_days: [],
      proposal: {
        ...base.proposal!,
        issues: [],
        days: base.proposal!.days.map((d) => ({ ...d, stops: d.stops.map((s) => ({ ...s, unresolved: false })) })),
        stays: [{ name: 'Lisbon', place_id: 'p1', unresolved: false, nights: base.proposal!.days.length }],
      },
    })
  }

  it('hides per-day Apply and applies everything at once', async () => {
    const spy = vi.spyOn(api, 'applyRun').mockResolvedValue(withStays())
    renderView(withStays())
    expect(screen.queryByRole('button', { name: /^Apply day \d+$/ })).toBeNull()
    expect(screen.getByText(/Stay in Lisbon/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Apply all' }))
    expect(spy).toHaveBeenCalledWith(TRIP, expect.any(String), undefined)
  })
})
