import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { PlannerRun } from './api'
import { PlannerSheet } from './PlannerSheet'
import { run, TRIP } from './testUtil'

function renderSheet(runs: PlannerRun[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const ui = (list: PlannerRun[]) => (
    <QueryClientProvider client={client}>
      <PlannerSheet
        tripId={TRIP}
        runs={list}
        canDraft
        canEdit
        onClose={() => {}}
        onPreview={() => {}}
      />
    </QueryClientProvider>
  )
  const view = render(ui(runs))
  return { rerender: (list: PlannerRun[]) => view.rerender(ui(list)) }
}

const live = () => screen.getByTestId('planner-live')

describe('PlannerSheet live announcements', () => {
  it('announces a draft that fails while the sheet is open', () => {
    const { rerender } = renderSheet([run({ id: 'd1', kind: 'draft', status: 'running', proposal: null })])
    rerender([run({ id: 'd1', kind: 'draft', status: 'failed', proposal: null, error: 'Model timed out' })])
    expect(live()).toHaveTextContent('Draft failed: Model timed out')
  })

  it('does not announce a reflow that fails as a draft', () => {
    const { rerender } = renderSheet([run({ id: 'r1', kind: 'reflow', status: 'running', proposal: null })])
    rerender([run({ id: 'r1', kind: 'reflow', status: 'failed', proposal: null, error: 'Model timed out' })])
    expect(live()).toBeEmptyDOMElement()
  })

  it('does not announce a reflow that becomes ready as a draft', () => {
    const { rerender } = renderSheet([run({ id: 'r1', kind: 'reflow', status: 'running', proposal: null })])
    rerender([run({ id: 'r1', kind: 'reflow', status: 'proposed' })])
    expect(live()).not.toHaveTextContent('Draft ready')
    expect(live()).toBeEmptyDOMElement()
  })

  it('still announces a draft that becomes ready when a reflow changes in the same update', () => {
    const { rerender } = renderSheet([
      run({ id: 'd1', kind: 'draft', status: 'running', proposal: null }),
      run({ id: 'r1', kind: 'reflow', status: 'running', proposal: null }),
    ])
    rerender([run({ id: 'd1', kind: 'draft', status: 'proposed' }), run({ id: 'r1', kind: 'reflow', status: 'failed', error: 'boom' })])
    expect(live()).toHaveTextContent('Draft ready')
    expect(live()).not.toHaveTextContent('Draft failed')
  })
})
