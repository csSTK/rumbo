import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { renderWithI18n } from '../../test/renderWithI18n'
import { NewTripSheet } from './NewTripSheet'

vi.mock('../map/TripMap', () => ({ default: () => <div data-testid="map" /> }))

const porto = {
  id: 'p-porto', name: 'Porto', longitude: -8.61, latitude: 41.15, address: 'Porto, Portugal',
  country_code: 'PT', timezone: 'Europe/Lisbon', category: 'city',
}

beforeEach(async () => {
  await db.clearAll()
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) =>
      Promise.resolve(
        url.startsWith('/api/places/search') ? Response.json([porto]) : Response.json({ code: 'nf', message: url }, { status: 404 }),
      ),
    ),
  )
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const onCreated = vi.fn()
  await renderWithI18n(
    <QueryClientProvider client={client}>
      <NewTripSheet onClose={vi.fn()} onCreated={onCreated} />
    </QueryClientProvider>,
    { language: 'de' },
  )
  return { user: userEvent.setup(), onCreated }
}

describe('NewTripSheet (de)', () => {
  it('shows German labels, travel styles and the city hint', async () => {
    const { user } = await setup()
    const dialog = screen.getByRole('dialog', { name: 'Wohin?' })
    const search = within(dialog).getByRole('searchbox', { name: 'Wohin?' })
    expect(search).toHaveAttribute('placeholder', 'Ort suchen')
    expect(within(dialog).getByText('Reisestil')).toBeInTheDocument()
    expect(within(dialog).getByLabelText('Von')).toBeInTheDocument()
    expect(within(dialog).getByLabelText('Bis')).toBeInTheDocument()
    expect(within(dialog).getByText('Name, Budget und Mitglieder kannst du später festlegen.')).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Abbrechen' })).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Reise anlegen' })).toBeInTheDocument()
    await user.click(within(dialog).getByRole('radio', { name: 'Städtereise' }))
    await user.type(search, 'Por')
    await user.click(await within(dialog).findByRole('button', { name: /Porto/ }))
    expect(within(dialog).getByText('Wir planen innerhalb von Porto.')).toBeInTheDocument()
  })

  it('shows the German date-order error', async () => {
    const { user } = await setup()
    const dialog = screen.getByRole('dialog', { name: 'Wohin?' })
    await user.type(within(dialog).getByLabelText('Von'), '2027-06-10')
    await user.type(within(dialog).getByLabelText('Bis'), '2027-06-01')
    await user.click(within(dialog).getByRole('button', { name: 'Reise anlegen' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Das Enddatum darf nicht vor dem Startdatum liegen.')
  })

  it('names an untitled trip in German', async () => {
    const { user, onCreated } = await setup()
    await user.click(screen.getByRole('button', { name: 'Reise anlegen' }))
    await vi.waitFor(() => expect(onCreated).toHaveBeenCalled())
    const trips = await db.trips.toArray()
    expect(trips[0].title).toBe('Neue Reise')
  })
})
