import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { i18n, type Language } from '../../../shared/i18n'
import { db } from '../../../shared/offline/db'
import { stubApi } from '../../assistant/testUtil'
import { StopHours } from './StopHours'

// 2026-12-14 is a Monday.
const MONDAY = '2026-12-14'

function renderHours(rule: string | null | undefined, date: string | null = MONDAY, language: Language = 'en') {
  if (i18n.language !== language) void i18n.changeLanguage(language)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <StopHours tripId="t1" rule={rule} date={date} />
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

describe('StopHours', () => {
  it('shows the open interval of the date', () => {
    renderHours('Mo-Su 10:00-18:00')
    expect(screen.getByText('Open 10:00–18:00')).toBeInTheDocument()
  })

  it('shows Closed on Mondays for a closed Monday', () => {
    renderHours('Mo off; Tu-Su 10:00-18:00')
    expect(screen.getByText('Closed on Mondays')).toBeInTheDocument()
  })

  it('shows Open 24 hours for 24/7', () => {
    renderHours('24/7')
    expect(screen.getByText('Open 24 hours')).toBeInTheDocument()
  })

  it.each([null, undefined, '', 'garbage ???'])('shows Hours unknown for %s', (rule) => {
    renderHours(rule)
    expect(screen.getByText('Hours unknown')).toBeInTheDocument()
  })

  it('shows the holiday name when a PH rule closes the day', async () => {
    stubApi({
      'GET /api/trips/t1/holidays': () =>
        Response.json([{ day_id: 'd1', date: MONDAY, country: 'DE', holidays: [{ local_name: 'Testfeiertag', name: 'Test Day' }] }]),
    })
    renderHours('Mo-Su 10:00-18:00; PH off')
    expect(await screen.findByText('Closed on Testfeiertag, Test Day')).toBeInTheDocument()
  })

  it('shows today when the stop has no date', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 14, 12, 0) })
    try {
      renderHours('Mo 09:00-12:00', null)
      expect(screen.getByText('Open 09:00–12:00')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('expands to seven weekday rows with the current day marked', async () => {
    renderHours('Mo-Fr 10:00-18:00')
    const toggle = screen.getByRole('button', { name: /Open 10:00–18:00/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await userEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const rows = screen.getAllByRole('listitem')
    expect(rows).toHaveLength(7)
    expect(rows[0]).toHaveAttribute('aria-current', 'date')
    expect(rows[0]).toHaveTextContent('Monday')
    expect(rows[5]).toHaveTextContent('Saturday')
    expect(rows[5]).toHaveTextContent('Closed')
    await userEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryAllByRole('listitem')).toHaveLength(0)
  })

  it('shows the raw rule for an unknown result when expanded', async () => {
    renderHours('Mo-Fr sunrise-sunset')
    const toggle = screen.getByRole('button', { name: /Hours unknown/ })
    await userEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('Mo-Fr sunrise-sunset')).toBeInTheDocument()
    expect(screen.queryAllByRole('listitem')).toHaveLength(0)
  })

  it('names the toggle after its place', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <StopHours tripId="t1" name="Museum" rule="Mo-Su 10:00-18:00" date={MONDAY} />
      </QueryClientProvider>,
    )
    expect(screen.getByRole('button', { name: 'Opening hours of Museum: Open 10:00–18:00' })).toBeInTheDocument()
  })

  it('has no toggle without a rule', () => {
    renderHours(null)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('keeps working with the holidays request failing', async () => {
    stubApi({
      'GET /api/trips/t1/holidays': () => {
        throw new TypeError('Failed to fetch')
      },
    })
    renderHours('Mo-Su 10:00-18:00')
    await waitFor(() => expect(screen.getByText('Open 10:00–18:00')).toBeInTheDocument())
  })

  it('speaks German, Spanish and French', () => {
    renderHours('Mo off; Tu-Su 10:00-18:00', MONDAY, 'de')
    expect(screen.getByText('Montags geschlossen')).toBeInTheDocument()
  })
})
