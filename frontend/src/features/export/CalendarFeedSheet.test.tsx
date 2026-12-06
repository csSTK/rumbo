import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { CalendarFeedSheet } from './CalendarFeedSheet'

afterEach(() => vi.unstubAllGlobals())

interface State {
  active: boolean
  url?: string
  failCreate?: boolean
}

function stubApi(state: State) {
  const fn = vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    if (url !== '/api/trips/t1/calendar-feed') return Promise.reject(new Error(`unexpected ${url}`))
    if (method === 'GET') {
      return Promise.resolve(
        Response.json({ active: state.active, created_at: state.active ? '2026-11-09T10:00:00Z' : null }),
      )
    }
    if (method === 'POST') {
      if (state.failCreate) {
        return Promise.resolve(Response.json({ code: 'forbidden', message: 'Nope' }, { status: 403 }))
      }
      state.active = true
      return Promise.resolve(
        Response.json(
          { url: state.url ?? 'https://rumbo.example/calendar/tok_abc.ics', created_at: '2026-11-09T11:00:00Z' },
          { status: 201 },
        ),
      )
    }
    if (method === 'DELETE') {
      state.active = false
      return Promise.resolve(new Response(null, { status: 204 }))
    }
    return Promise.reject(new Error(`unexpected ${method}`))
  })
  vi.stubGlobal('fetch', fn)
  return fn
}

const methods = (fn: ReturnType<typeof stubApi>) => fn.mock.calls.map((c) => (c[1] as RequestInit | undefined)?.method ?? 'GET')

async function renderSheet(language: 'en' | 'de' = 'en') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const onClose = vi.fn()
  const ui = (
    <QueryClientProvider client={client}>
      <CalendarFeedSheet tripId="t1" onClose={onClose} />
    </QueryClientProvider>
  )
  const view = await renderWithI18n(ui, { language })
  return { ...view, ui, onClose, client }
}

describe('CalendarFeedSheet', () => {
  it('offers to create a link when none exists and shows the safety texts', async () => {
    stubApi({ active: false })
    await renderSheet()
    expect(await screen.findByRole('button', { name: 'Create calendar link' })).toBeInTheDocument()
    expect(screen.getByText(/Anyone with the link can read this calendar/)).toBeInTheDocument()
    expect(screen.getByText(/Google Calendar can take up to a day/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Revoke link' })).not.toBeInTheDocument()
  })

  it('shows the URL once with Copy and a webcal link after creating', async () => {
    const fn = stubApi({ active: false })
    const writeText = vi.fn(() => Promise.resolve())
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    await renderSheet()
    await userEvent.click(await screen.findByRole('button', { name: 'Create calendar link' }))
    const field = await screen.findByLabelText('Calendar link')
    expect(field).toHaveValue('https://rumbo.example/calendar/tok_abc.ics')
    expect(screen.getByText(/shown only once/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open in calendar' })).toHaveAttribute(
      'href',
      'webcal://rumbo.example/calendar/tok_abc.ics',
    )
    await userEvent.click(screen.getByRole('button', { name: 'Copy' }))
    expect(writeText).toHaveBeenCalledWith('https://rumbo.example/calendar/tok_abc.ics')
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument()
    expect(methods(fn)).toContain('POST')
    expect(screen.queryByText(/does not use https/)).not.toBeInTheDocument()
  })

  it('shows only the status after closing and reopening', async () => {
    stubApi({ active: false })
    const first = await renderSheet()
    await userEvent.click(await screen.findByRole('button', { name: 'Create calendar link' }))
    await screen.findByLabelText('Calendar link')
    first.unmount()
    await renderSheet()
    expect(await screen.findByRole('button', { name: 'Replace link' })).toBeInTheDocument()
    expect(screen.queryByLabelText('Calendar link')).not.toBeInTheDocument()
    expect(screen.getByText(/active since/)).toBeInTheDocument()
  })

  it('shows the https hint and an http webcal link only for a non-https URL', async () => {
    stubApi({ active: false, url: 'http://localhost:8000/calendar/tok.ics' })
    await renderSheet()
    await userEvent.click(await screen.findByRole('button', { name: 'Create calendar link' }))
    expect(await screen.findByText(/does not use https/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open in calendar' })).toHaveAttribute(
      'href',
      'webcal://localhost:8000/calendar/tok.ics',
    )
  })

  it('replaces the link after a confirmation and shows the new URL', async () => {
    const fn = stubApi({ active: true })
    await renderSheet()
    await userEvent.click(await screen.findByRole('button', { name: 'Replace link' }))
    expect(methods(fn)).not.toContain('POST')
    await userEvent.click(screen.getByRole('button', { name: 'Yes, continue' }))
    expect(await screen.findByLabelText('Calendar link')).toBeInTheDocument()
    expect(methods(fn)).toContain('POST')
  })

  it('does nothing when a confirmation is cancelled', async () => {
    const fn = stubApi({ active: true })
    await renderSheet()
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke link' }))
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(methods(fn)).toEqual(['GET'])
    expect(screen.getByRole('button', { name: 'Revoke link' })).toBeInTheDocument()
  })

  it('revokes the link after a confirmation and returns to the create state', async () => {
    const fn = stubApi({ active: true })
    await renderSheet()
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke link' }))
    await userEvent.click(screen.getByRole('button', { name: 'Yes, continue' }))
    expect(await screen.findByRole('button', { name: 'Create calendar link' })).toBeInTheDocument()
    expect(methods(fn)).toContain('DELETE')
  })

  it('shows the error when creating fails', async () => {
    stubApi({ active: false, failCreate: true })
    await renderSheet()
    await userEvent.click(await screen.findByRole('button', { name: 'Create calendar link' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Nope')
    expect(screen.queryByLabelText('Calendar link')).not.toBeInTheDocument()
  })

  it('shows German texts in German', async () => {
    stubApi({ active: false })
    await renderSheet('de')
    expect(await screen.findByRole('button', { name: 'Kalenderlink erstellen' })).toBeInTheDocument()
    expect(screen.getByText(/Jeder mit dem Link kann diesen Kalender lesen/)).toBeInTheDocument()
  })

  it('closes from the Close button', async () => {
    stubApi({ active: false })
    const { onClose } = await renderSheet()
    const dialog = await screen.findByRole('dialog', { name: 'Subscribe to calendar' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })

  it('does not keep the URL in the mutation cache after the sheet closes', async () => {
    stubApi({ active: false })
    const { client, unmount } = await renderSheet()
    await userEvent.click(await screen.findByRole('button', { name: 'Create calendar link' }))
    await screen.findByLabelText('Calendar link')
    unmount()
    // gcTime 0 removes the mutation on the next tick.
    await waitFor(() => {
      const cached = client.getMutationCache().getAll().map((m) => JSON.stringify(m.state.data ?? null))
      expect(cached.join()).not.toContain('tok_abc')
    })
  })

  it('moves focus into the confirm block and back to the action on cancel', async () => {
    stubApi({ active: true })
    await renderSheet()
    const revoke = await screen.findByRole('button', { name: 'Revoke link' })
    await userEvent.click(revoke)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus())
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Revoke link' })).toHaveFocus())
  })

  it('names the confirm group by its question', async () => {
    stubApi({ active: true })
    await renderSheet()
    await userEvent.click(await screen.findByRole('button', { name: 'Replace link' }))
    expect(screen.getByRole('group', { name: /Replace the link\?/ })).toBeInTheDocument()
  })

  it('announces the copy result and says so when the clipboard is blocked', async () => {
    stubApi({ active: false })
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn(() => Promise.reject(new Error('blocked'))) },
      configurable: true,
    })
    await renderSheet()
    await userEvent.click(await screen.findByRole('button', { name: 'Create calendar link' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Copy' }))
    expect(await screen.findByRole('status')).toHaveTextContent('copy it by hand')
  })

  it('announces a successful copy', async () => {
    stubApi({ active: false })
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(() => Promise.resolve()) }, configurable: true })
    await renderSheet()
    await userEvent.click(await screen.findByRole('button', { name: 'Create calendar link' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Copy' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Copied to the clipboard.')
  })
})
