import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../../test/renderWithI18n'
import type { Readiness } from './readiness'
import { ReadinessLine } from './ReadinessLine'

const base: Readiness = {
  hasStays: true,
  nights: 6,
  nightsCovered: 2,
  nightsOpen: 4,
  transfers: 4,
  transfersCovered: 1,
  transfersOpen: 3,
  emptyDays: 0,
  emptyDayIds: [],
  openNights: [],
  openNightsOutsideStays: [],
  percent: 30,
  firstUncoveredNight: { first: 'd0', last: 'd1' },
  firstOpenGap: { next: null, defaults: { from: null, to: null, date: '2027-04-03' } },
}

describe('ReadinessLine', () => {
  it('shows the percentage and the open counts', async () => {
    await renderWithI18n(<ReadinessLine readiness={base} canEdit onAddLodging={vi.fn()} onAddTransport={vi.fn()} />)
    expect(screen.getByText('30% planned')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^4 nights without a bed$/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^3 transfers open$/ })).toBeInTheDocument()
  })

  it('opens the lodging picker for the first uncovered night', async () => {
    const onAddLodging = vi.fn()
    await renderWithI18n(<ReadinessLine readiness={base} canEdit onAddLodging={onAddLodging} />)
    await userEvent.click(screen.getByRole('button', { name: /^4 nights without a bed$/ }))
    expect(onAddLodging).toHaveBeenCalledWith({ first: 'd0', last: 'd1' })
  })

  it('opens Add transport with the gap defaults', async () => {
    const onAddTransport = vi.fn()
    await renderWithI18n(<ReadinessLine readiness={base} canEdit onAddTransport={onAddTransport} />)
    await userEvent.click(screen.getByRole('button', { name: /^3 transfers open$/ }))
    expect(onAddTransport).toHaveBeenCalledWith(base.firstOpenGap!.defaults)
  })

  it('shows the counts without actions for a viewer', async () => {
    await renderWithI18n(<ReadinessLine readiness={base} canEdit={false} onAddLodging={vi.fn()} onAddTransport={vi.fn()} />)
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByText(/4 nights without a bed/)).toBeInTheDocument()
    expect(screen.getByText(/3 transfers open/)).toBeInTheDocument()
  })

  it('shows viewers a neutral text instead of the set-up prompt', async () => {
    await renderWithI18n(<ReadinessLine readiness={{ ...base, hasStays: false, percent: null }} canEdit={false} onSetUp={vi.fn()} />)
    expect(screen.getByText('No route yet')).toBeInTheDocument()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('prompts to set up the route when there are no stays', async () => {
    await renderWithI18n(<ReadinessLine readiness={{ ...base, hasStays: false, percent: null }} canEdit />)
    expect(screen.getByText('Set up your route')).toBeInTheDocument()
    expect(screen.queryByText(/planned/)).toBeNull()
  })

  it('is worded in German with plurals', async () => {
    await renderWithI18n(<ReadinessLine readiness={{ ...base, nightsOpen: 1, transfersOpen: 1 }} canEdit onAddLodging={vi.fn()} onAddTransport={vi.fn()} />, { language: 'de' })
    expect(screen.getByText('30 % geplant')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^1 Nacht ohne Bett$/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^1 Transfer offen$/ })).toBeInTheDocument()
  })

  it('shows all planned when nothing is open', async () => {
    await renderWithI18n(<ReadinessLine readiness={{ ...base, percent: 100, nightsOpen: 0, transfersOpen: 0, firstUncoveredNight: null, firstOpenGap: null }} canEdit />)
    expect(screen.getByText('100% planned')).toBeInTheDocument()
    expect(screen.queryByRole('button')).toBeNull()
  })
})
