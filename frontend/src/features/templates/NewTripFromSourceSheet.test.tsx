import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../shared/api/apiFetch'
import { renderWithI18n } from '../../test/renderWithI18n'
import { NewTripFromSourceSheet, type TripSource } from './NewTripFromSourceSheet'

const apiFetch = vi.hoisted(() => vi.fn())
const navigate = vi.hoisted(() => vi.fn())
const syncNow = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../../shared/api/apiFetch', async (orig) => ({ ...(await orig<object>()), apiFetch }))
vi.mock('../../shared/offline/instance', () => ({ syncEngine: { syncNow } }))
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }))

afterEach(() => {
  vi.restoreAllMocks()
  apiFetch.mockReset()
  navigate.mockReset()
  syncNow.mockClear()
})

const NEW_TRIP = { id: 'new-trip-id', title: 'Portugal (copy)' }
const TRIP: TripSource = { kind: 'trip', id: 'trip-1', title: 'Portugal' }
const TEMPLATE: TripSource = { kind: 'template', id: 'tpl-1', title: 'Coast week' }

async function renderSheet(
  source: TripSource = TRIP,
  language: 'en' | 'de' = 'en',
  onCreated?: (t: unknown) => void,
  onClose: () => void = () => {},
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await renderWithI18n(
    <QueryClientProvider client={client}>
      <NewTripFromSourceSheet source={source} onClose={onClose} onCreated={onCreated} />
    </QueryClientProvider>,
    { language },
  )
}

function setOnline(online: boolean) {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online)
  act(() => void window.dispatchEvent(new Event(online ? 'online' : 'offline')))
}

describe('NewTripFromSourceSheet (duplicate)', () => {
  it('prefills the title with the source title and leaves the start date empty', async () => {
    await renderSheet()
    expect(screen.getByRole('dialog', { name: 'Duplicate trip' })).toBeInTheDocument()
    expect(screen.getByLabelText('Title')).toHaveValue('Portugal')
    expect(screen.getByLabelText('Start date')).toHaveValue('')
    expect(screen.getByText('Copies the plan, not bookings, expenses, photos or private notes.')).toBeInTheDocument()
  })

  it('duplicates without a start date and opens the new trip after syncing', async () => {
    apiFetch.mockResolvedValue(NEW_TRIP)
    const onCreated = vi.fn()
    await renderSheet(TRIP, 'en', onCreated)
    await userEvent.click(screen.getByRole('button', { name: 'Duplicate' }))
    await waitFor(() => expect(navigate).toHaveBeenCalled())
    expect(apiFetch).toHaveBeenCalledWith('/trips/trip-1/duplicate', {
      method: 'POST',
      body: JSON.stringify({ title: 'Portugal', start_date: null }),
    })
    expect(syncNow).toHaveBeenCalled()
    expect(onCreated).toHaveBeenCalledWith(NEW_TRIP)
    expect(navigate).toHaveBeenCalledWith({ to: '/trips/$tripId', params: { tripId: 'new-trip-id' }, search: { overview: true } })
  })

  it('closes itself after a successful create', async () => {
    apiFetch.mockResolvedValue(NEW_TRIP)
    const onClose = vi.fn()
    await renderSheet(TRIP, 'en', undefined, onClose)
    await userEvent.click(screen.getByRole('button', { name: 'Duplicate' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  })

  it('stays open after a failed create', async () => {
    apiFetch.mockRejectedValue(new ApiError(500, { code: 'x', message: 'boom' }))
    const onClose = vi.fn()
    await renderSheet(TRIP, 'en', undefined, onClose)
    await userEvent.click(screen.getByRole('button', { name: 'Duplicate' }))
    await screen.findByRole('alert')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('sends the edited title and the chosen start date', async () => {
    apiFetch.mockResolvedValue(NEW_TRIP)
    await renderSheet()
    const title = screen.getByLabelText('Title')
    await userEvent.clear(title)
    await userEvent.type(title, 'Portugal again')
    await userEvent.type(screen.getByLabelText('Start date'), '2027-05-03')
    await userEvent.click(screen.getByRole('button', { name: 'Duplicate' }))
    await waitFor(() => expect(apiFetch).toHaveBeenCalled())
    expect(JSON.parse(apiFetch.mock.calls[0][1].body)).toEqual({ title: 'Portugal again', start_date: '2027-05-03' })
  })

  it('shows the server error text and stays open', async () => {
    apiFetch.mockRejectedValue(new ApiError(409, { code: 'template_limit_reached', message: 'x' }))
    await renderSheet()
    await userEvent.click(screen.getByRole('button', { name: 'Duplicate' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('You have reached the template limit. Delete one to save another.')
    expect(navigate).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Duplicate' })).toBeEnabled()
  })

  it('disables Duplicate offline and explains why', async () => {
    setOnline(false)
    await renderSheet()
    expect(screen.getByRole('button', { name: 'Duplicate' })).toHaveAccessibleDescription('You are offline. Connect to the internet to copy or save a plan.')
    expect(screen.getByRole('button', { name: 'Duplicate' })).toBeDisabled()
    expect(screen.getByText('You are offline. Connect to the internet to copy or save a plan.')).toBeInTheDocument()
  })

  it('disables Duplicate without a title', async () => {
    await renderSheet()
    await userEvent.clear(screen.getByLabelText('Title'))
    expect(screen.getByRole('button', { name: 'Duplicate' })).toBeDisabled()
  })

  it('shows German texts', async () => {
    await renderSheet(TRIP, 'de')
    expect(screen.getByRole('dialog', { name: 'Reise duplizieren' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Duplizieren' })).toBeInTheDocument()
  })
})

describe('NewTripFromSourceSheet (template mode)', () => {
  it('creates a trip from the template', async () => {
    apiFetch.mockResolvedValue(NEW_TRIP)
    await renderSheet(TEMPLATE)
    expect(screen.getByRole('dialog', { name: 'Start a trip from this template' })).toBeInTheDocument()
    expect(screen.getByLabelText('Trip title')).toHaveValue('Coast week')
    await userEvent.type(screen.getByLabelText('Start date'), '2027-06-01')
    await userEvent.click(screen.getByRole('button', { name: 'Create trip' }))
    await waitFor(() => expect(navigate).toHaveBeenCalled())
    expect(apiFetch).toHaveBeenCalledWith('/templates/tpl-1/trips', {
      method: 'POST',
      body: JSON.stringify({ title: 'Coast week', start_date: '2027-06-01' }),
    })
  })
})
