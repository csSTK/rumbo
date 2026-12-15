import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '../../../shared/i18n'
import { db } from '../../../shared/offline/db'
import { stubApi } from '../../assistant/testUtil'
import { OpensLaterHint } from './OpensLaterHint'

const stop = (arrival: string | null, rule: string | null) => ({
  planned_arrival: arrival,
  place: { name: 'Museum', opening_hours: rule },
})

function renderHint(stops: ReturnType<typeof stop>[], date: string | null = '2026-12-14') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <OpensLaterHint tripId="t1" stops={stops} date={date} />
    </QueryClientProvider>,
  )
}

beforeEach(async () => {
  await db.meta.clear()
  stubApi({ 'GET /api/trips/t1/holidays': () => Response.json([]) })
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await i18n.changeLanguage('en')
})

describe('OpensLaterHint', () => {
  it('shows Opens at 10:00 for a first timed stop at 09:00', async () => {
    renderHint([stop('09:00', 'Mo-Su 10:00-18:00')])
    expect(await screen.findByText(/Opens at 10:00/)).toBeInTheDocument()
    expect(screen.getByText('Museum')).toBeInTheDocument()
  })

  it('shows nothing at 10:30', () => {
    const { container } = renderHint([stop('10:30', 'Mo-Su 10:00-18:00')])
    expect(container).toBeEmptyDOMElement()
  })

  it('shows nothing with unknown hours', () => {
    const { container } = renderHint([stop('09:00', null)])
    expect(container).toBeEmptyDOMElement()
  })

  it('shows nothing for an undated day', () => {
    const { container } = renderHint([stop('09:00', 'Mo-Su 10:00-18:00')], null)
    expect(container).toBeEmptyDOMElement()
  })

  it('is an info note, not a warning or alert', async () => {
    renderHint([stop('09:00', 'Mo-Su 10:00-18:00')])
    const note = await screen.findByRole('note')
    expect(note).toHaveClass('opens-later')
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
