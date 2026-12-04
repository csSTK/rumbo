import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { i18n, type Language } from '../../shared/i18n'
import { db } from '../../shared/offline/db'
import { stubApi } from '../assistant/testUtil'
import type { DayHolidays } from './api'
import { HolidayBadge } from './HolidayBadge'

const DE_DAY: DayHolidays = {
  day_id: 'd1', date: '2026-10-03', country: 'DE',
  holidays: [{ local_name: 'Tag der Deutschen Einheit', name: 'German Unity Day' }],
}
const FR_DAY: DayHolidays = {
  day_id: 'd2', date: '2026-07-14', country: 'FR',
  holidays: [{ local_name: 'Fête nationale', name: 'Bastille Day' }],
}
const SAME: DayHolidays = {
  day_id: 'd3', date: '2026-12-25', country: 'US',
  holidays: [{ local_name: 'Christmas Day', name: 'Christmas Day' }],
}
const TWO: DayHolidays = {
  day_id: 'd4', date: '2026-05-01', country: 'FR',
  holidays: [{ local_name: 'Fête du Travail', name: 'Labour Day' }, { local_name: 'Jour test', name: 'Test Day' }],
}
const ALL = [DE_DAY, FR_DAY, SAME, TWO]

const offline = () => {
  throw new TypeError('Failed to fetch')
}

function renderBadge(dayId: string, language: Language = 'en') {
  if (i18n.language !== language) void i18n.changeLanguage(language)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <HolidayBadge tripId="t1" dayId={dayId} />
    </QueryClientProvider>,
  )
}

beforeEach(async () => {
  await db.meta.clear()
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('HolidayBadge', () => {
  it('shows the local name', async () => {
    stubApi({ 'GET /api/trips/t1/holidays': () => Response.json(ALL) })
    renderBadge('d2')
    expect(await screen.findByText('Fête nationale')).toBeInTheDocument()
  })

  it('shows the second name only when it differs', async () => {
    stubApi({ 'GET /api/trips/t1/holidays': () => Response.json(ALL) })
    renderBadge('d3')
    const badge = await screen.findByLabelText('Public holiday: Christmas Day')
    expect(badge.querySelector('.holiday-badge__second')).toBeNull()
  })

  it('English UI shows the local and the English name', async () => {
    stubApi({ 'GET /api/trips/t1/holidays': () => Response.json(ALL) })
    renderBadge('d1')
    const badge = await screen.findByLabelText(/Public holiday: Tag der Deutschen Einheit, German Unity Day/)
    expect(badge).toHaveTextContent('Tag der Deutschen Einheit')
    expect(badge).toHaveTextContent('German Unity Day')
  })

  it('German UI for a DE day shows the local name only', async () => {
    stubApi({ 'GET /api/trips/t1/holidays': () => Response.json(ALL) })
    renderBadge('d1', 'de')
    const badge = await screen.findByLabelText('Feiertag: Tag der Deutschen Einheit')
    expect(badge).not.toHaveTextContent('German Unity Day')
  })

  it('German UI for a FR day shows the local name plus the English name', async () => {
    stubApi({ 'GET /api/trips/t1/holidays': () => Response.json(ALL) })
    renderBadge('d2', 'de')
    const badge = await screen.findByLabelText('Feiertag: Fête nationale, Bastille Day')
    expect(badge).toHaveTextContent('Bastille Day')
  })

  it('lists every holiday of the day', async () => {
    stubApi({ 'GET /api/trips/t1/holidays': () => Response.json(ALL) })
    renderBadge('d4')
    expect(await screen.findByText('Fête du Travail')).toBeInTheDocument()
    expect(screen.getByText('Jour test')).toBeInTheDocument()
  })

  it('renders nothing without holidays', async () => {
    const calls = stubApi({ 'GET /api/trips/t1/holidays': () => Response.json(ALL) })
    const { container } = renderBadge('other')
    await waitFor(() => expect(calls.length).toBeGreaterThan(0))
    await new Promise((r) => setTimeout(r, 20))
    expect(container).toBeEmptyDOMElement()
  })

  it('renders from the offline copy when apiFetch rejects', async () => {
    stubApi({ 'GET /api/trips/t1/holidays': () => Response.json(ALL) })
    const first = renderBadge('d2')
    await screen.findByText('Fête nationale')
    first.unmount()
    stubApi({ 'GET /api/trips/t1/holidays': offline })
    renderBadge('d2')
    expect(await screen.findByText('Fête nationale')).toBeInTheDocument()
  })
})
