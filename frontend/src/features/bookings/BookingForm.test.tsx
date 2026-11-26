import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '../../shared/i18n'
import { db } from '../../shared/offline/db'
import { type Member, membersQuery } from '../trips/members/api'
import { BookingForm } from './BookingForm'

const TRIP = '11111111-1111-4111-8111-111111111111'

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await i18n.changeLanguage('en')
  await db.clearAll()
})

function renderForm(onSubmit: (input: unknown) => void, initial?: Record<string, unknown>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <BookingForm
        tripId={TRIP}
        initial={initial}
        hideStop
        hideTravellers
        onSubmit={onSubmit}
      />
    </QueryClientProvider>,
  )
}

describe('BookingForm ferry details', () => {
  it('shows and submits the ferry route number', async () => {
    const onSubmit = vi.fn()
    renderForm(onSubmit)
    const user = userEvent.setup()

    await user.selectOptions(screen.getByLabelText('Type'), 'ferry')
    await user.type(screen.getByLabelText('Route number'), 'Route 7')
    await user.click(screen.getByRole('button', { name: 'Save booking' }))

    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onSubmit.mock.calls[0][0].details).toEqual({ route_number: 'Route 7' })
  })

  it('limits the ferry route number to 100 characters', async () => {
    renderForm(vi.fn(), { type: 'ferry', details: {} })

    expect(screen.getByLabelText('Route number')).toHaveAttribute('maxLength', '100')
  })

  it('shows the German route number label', async () => {
    await i18n.changeLanguage('de')
    renderForm(vi.fn(), { type: 'ferry', details: {} })

    expect(screen.getByLabelText('Routennummer')).toBeInTheDocument()
  })
})

describe('BookingForm traveller picker offline', () => {
  it('lists the stored trip members while offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await db.setMeta(`members:${TRIP}`, [
      { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' },
      { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' },
    ])
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <BookingForm tripId={TRIP} hideStop onSubmit={vi.fn()} />
      </QueryClientProvider>,
    )
    expect(await screen.findByLabelText('Bo')).toBeInTheDocument()
    expect(screen.getByLabelText('Ada')).toBeInTheDocument()
  })

  const STORED: Member[] = [
    { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' },
    { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' },
  ]
  const INITIAL = { type: 'train', provider: 'Renfe', details: {}, traveller_ids: ['u1', 'u9'] }

  function renderPicker(onSubmit: (input: unknown) => void) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <BookingForm tripId={TRIP} initial={INITIAL} hideStop onSubmit={onSubmit} />
      </QueryClientProvider>,
    )
  }

  it('keeps a traveller the stored list does not know when saving offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await db.setMeta(`members:${TRIP}`, STORED)
    const onSubmit = vi.fn()
    renderPicker(onSubmit)
    await screen.findByLabelText('Bo')
    await userEvent.click(screen.getByRole('button', { name: 'Save booking' }))
    expect(onSubmit.mock.calls[0][0].traveller_ids).toEqual(['u1', 'u9'])
  })

  it('keeps the unknown traveller when only one visible traveller changes offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await db.setMeta(`members:${TRIP}`, STORED)
    const onSubmit = vi.fn()
    renderPicker(onSubmit)
    await userEvent.click(await screen.findByLabelText('Ada'))
    await userEvent.click(screen.getByRole('button', { name: 'Save booking' }))
    expect(onSubmit.mock.calls[0][0].traveller_ids).toEqual(['u9'])
  })

  it('drops a traveller who is no longer a member when the list is fresh from the server', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json(STORED))))
    const onSubmit = vi.fn()
    renderPicker(onSubmit)
    await screen.findByLabelText('Bo')
    await userEvent.click(screen.getByRole('button', { name: 'Save booking' }))
    expect(onSubmit.mock.calls[0][0].traveller_ids).toEqual(['u1'])
  })

  it('keeps an unknown traveller when the device went offline after fetching the list', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(membersQuery(TRIP).queryKey, STORED)
    const spy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    const onSubmit = vi.fn()
    render(
      <QueryClientProvider client={client}>
        <BookingForm tripId={TRIP} initial={INITIAL} hideStop onSubmit={onSubmit} />
      </QueryClientProvider>,
    )
    await screen.findByLabelText('Bo')
    await userEvent.click(screen.getByRole('button', { name: 'Save booking' }))
    expect(onSubmit.mock.calls[0][0].traveller_ids).toEqual(['u1', 'u9'])
    spy.mockRestore()
  })
})
