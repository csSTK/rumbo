import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { renderWithI18n } from '../../test/renderWithI18n'
import { stubApi } from '../assistant/testUtil'
import { BudgetIdeas } from './BudgetIdeas'

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await db.clearAll()
})

const HINTS = '/api/trips/t1/days/d1/hints'
const option = (id: string, category: string) => ({
  id, name: `Ort ${id}`, longitude: -9.3, latitude: 38.8, address: null, country_code: 'PT',
  timezone: 'Europe/Lisbon', category, opening_hours: null, details: {},
})

describe('BudgetIdeas in German', () => {
  it('shows German kind labels and the generic label for unknown kinds', async () => {
    stubApi({
      [`GET ${HINTS}`]: () =>
        Response.json({
          anchor: { name: 'Sintra', longitude: -9.3, latitude: 38.8 },
          options: [option('h', 'hostel'), option('g', 'guest_house'), option('c', 'campsite'), option('x', 'mystery')],
          links: [],
        }),
      'GET /api/ai-settings': () => Response.json({ active_provider: null, providers: [] }),
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    await renderWithI18n(
      <QueryClientProvider client={client}>
        <BudgetIdeas tripId="t1" dayId="d1" canEdit={false} onAdd={vi.fn()} />
      </QueryClientProvider>,
      { language: 'de' },
    )
    expect(await screen.findByText('Ort h')).toBeInTheDocument()
    expect(screen.getByText('Hostel')).toBeInTheDocument()
    expect(screen.getByText('Pension')).toBeInTheDocument()
    expect(screen.getByText('Campingplatz')).toBeInTheDocument()
    expect(screen.getByText('Unterkunft')).toBeInTheDocument()
    expect(screen.queryByText('guest_house')).toBeNull()
  })
})

describe('BudgetIdeas overnight parking in German', () => {
  it('shows the German label for overnight parking', async () => {
    stubApi({
      [`GET ${HINTS}`]: () =>
        Response.json({
          anchor: { name: 'Sintra', longitude: -9.3, latitude: 38.8 },
          options: [option('p', 'overnight_parking')],
          links: [],
        }),
      'GET /api/ai-settings': () => Response.json({ active_provider: null, providers: [] }),
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    await renderWithI18n(
      <QueryClientProvider client={client}>
        <BudgetIdeas tripId="t1" dayId="d1" canEdit={false} onAdd={vi.fn()} />
      </QueryClientProvider>,
      { language: 'de' },
    )
    expect(await screen.findByText('Ort p')).toBeInTheDocument()
    expect(screen.getByText('Stellplatz')).toBeInTheDocument()
    expect(screen.queryByText('overnight_parking')).toBeNull()
  })

  it('says in German that ideas need a connection offline and that there are none', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    stubApi({})
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = await renderWithI18n(
      <QueryClientProvider client={client}>
        <BudgetIdeas tripId="t1" dayId="d1" canEdit onAdd={vi.fn()} />
      </QueryClientProvider>,
      { language: 'de' },
    )
    expect(await screen.findByText('Für Ideen brauchst du eine Verbindung.')).toBeInTheDocument()
    view.unmount()
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    stubApi({
      [`GET ${HINTS}`]: () => Response.json({ anchor: null, options: [], links: [] }),
      'GET /api/ai-settings': () => Response.json({ active_provider: null, providers: [] }),
    })
    await renderWithI18n(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <BudgetIdeas tripId="t1" dayId="d1" canEdit onAdd={vi.fn()} />
      </QueryClientProvider>,
      { language: 'de' },
    )
    expect(await screen.findByText('Für diesen Tag gibt es noch keine Ideen.')).toBeInTheDocument()
  })
})
