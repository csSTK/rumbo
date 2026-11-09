import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { stubApi } from '../assistant/testUtil'
import { BudgetIdeas } from './BudgetIdeas'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const ai = (status: string) => () =>
  Response.json({ active_provider: 'anthropic', providers: [{ provider: 'anthropic', status, hint: null, base_url: null, model: null }] })
const HINTS = '/api/trips/t1/days/d1/hints'
const poi = {
  id: 'poi-hostel', name: 'Sintra Hostel', longitude: -9.3, latitude: 38.8, address: null, country_code: 'PT',
  timezone: 'Europe/Lisbon', category: 'hostel', opening_hours: null, details: {},
}
const hints = {
  anchor: { name: 'Sintra', longitude: -9.3, latitude: 38.8 },
  options: [poi],
  links: [
    { kind: 'accommodation', provider: 'hostelworld', label: 'Hostels on Hostelworld', url: 'https://www.hostelworld.com/s?q=Sintra' },
    { kind: 'transport', provider: 'rome2rio', label: 'Routes on Rome2rio', url: 'javascript:alert(1)' },
  ],
}

function setup(handlers: Parameters<typeof stubApi>[0], canEdit = true) {
  const calls = stubApi({ [`GET ${HINTS}`]: () => Response.json(hints), 'GET /api/ai-settings': ai('valid'), ...handlers })
  const onAdd = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <BudgetIdeas tripId="t1" dayId="d1" canEdit={canEdit} onAdd={onAdd} />
    </QueryClientProvider>,
  )
  return { calls, onAdd }
}

describe('BudgetIdeas', () => {
  it('shows OSM options and allowlisted links without any AI key', async () => {
    setup({ 'GET /api/ai-settings': ai('invalid') })
    expect(await screen.findByText('Sintra Hostel')).toBeInTheDocument()
    const link = screen.getByRole('link', { name: /Hostels on Hostelworld/ })
    expect(link).toHaveAttribute('href', 'https://www.hostelworld.com/s?q=Sintra')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    expect(screen.queryByRole('link', { name: /Rome2rio/ })).toBeNull() // non-http(s) never rendered
    await act(async () => {})
    expect(screen.queryByRole('button', { name: 'Get AI ideas' })).toBeNull()
  })

  it('adds an option as a sleep stop', async () => {
    const { onAdd } = setup({})
    await userEvent.click(await screen.findByRole('button', { name: 'Add Sintra Hostel as stop' }))
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ id: 'poi-hostel' }), 'sleep')
  })

  it('does not offer adding to viewers', async () => {
    setup({}, false)
    await screen.findByText('Sintra Hostel')
    expect(screen.queryByRole('button', { name: 'Add Sintra Hostel as stop' })).toBeNull()
  })

  it('loads AI hints only on demand and renders safe links', async () => {
    const { calls } = setup({
      [`POST ${HINTS}/ai`]: () =>
        Response.json({
          ai: true,
          fallback_reason: null,
          hints: [
            { text: 'Night bus to Porto is cheapest', kind: 'transport', url: 'https://www.flixbus.com/x' },
            { text: 'Bad link idea', kind: 'general', url: 'javascript:alert(1)' },
          ],
        }),
    })
    await screen.findByText('Sintra Hostel')
    expect(calls.some((c) => c.key.startsWith('POST'))).toBe(false)
    await userEvent.click(await screen.findByRole('button', { name: 'Get AI ideas' }))
    expect(await screen.findByText('Night bus to Porto is cheapest')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Open link/ })).toHaveAttribute('href', 'https://www.flixbus.com/x')
    expect(screen.getAllByRole('link', { name: /Open link/ })).toHaveLength(1)
  })

  it('says so when the AI fell back', async () => {
    setup({ [`POST ${HINTS}/ai`]: () => Response.json({ ai: false, fallback_reason: 'limit', hints: [] }) })
    await userEvent.click(await screen.findByRole('button', { name: 'Get AI ideas' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Daily AI limit reached.')
  })

  it('renders nothing and makes no request offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    const { calls } = setup({})
    await act(async () => {})
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByRole('region', { name: 'Budget ideas' })).toBeNull()
    expect(calls).toHaveLength(0)
  })

  it('has no AI button when the AI settings request fails', async () => {
    setup({ 'GET /api/ai-settings': () => Response.json({ code: 'nf', message: 'x' }, { status: 404 }) })
    await screen.findByText('Sintra Hostel')
    await act(async () => {})
    expect(screen.queryByRole('button', { name: 'Get AI ideas' })).toBeNull()
  })

  it('says so when the AI has no ideas', async () => {
    setup({ [`POST ${HINTS}/ai`]: () => Response.json({ ai: true, fallback_reason: null, hints: [] }) })
    await userEvent.click(await screen.findByRole('button', { name: 'Get AI ideas' }))
    expect(await screen.findByRole('status')).toHaveTextContent('No ideas this time.')
  })

  it('announces the pending AI request', async () => {
    setup({ [`POST ${HINTS}/ai`]: () => new Promise<Response>(() => {}) })
    await userEvent.click(await screen.findByRole('button', { name: 'Get AI ideas' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Thinking')
  })
})
