import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../shared/api/apiFetch'
import { renderWithI18n } from '../../test/renderWithI18n'
import { SaveTemplateSheet } from './SaveTemplateSheet'

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('../../shared/api/apiFetch', async (orig) => ({ ...(await orig<object>()), apiFetch }))
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}))

afterEach(() => {
  vi.restoreAllMocks()
  apiFetch.mockReset()
})

const SAVED = { id: 'tpl-1', title: 'Portugal' }

async function renderSheet(language: 'en' | 'de' = 'en') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await renderWithI18n(
    <QueryClientProvider client={client}>
      <SaveTemplateSheet tripId="trip-1" tripTitle="Portugal" onClose={() => {}} />
    </QueryClientProvider>,
    { language },
  )
}

describe('SaveTemplateSheet', () => {
  it('prefills the name with the trip title and says what is copied', async () => {
    await renderSheet()
    expect(screen.getByRole('dialog', { name: 'Save as template' })).toBeInTheDocument()
    expect(screen.getByLabelText('Template name')).toHaveValue('Portugal')
    expect(screen.getByLabelText('Description')).toHaveValue('')
    expect(screen.getByText('Copies the plan, not bookings, expenses, photos or private notes.')).toBeInTheDocument()
  })

  it('saves with name and description and links to My templates', async () => {
    apiFetch.mockResolvedValue(SAVED)
    await renderSheet()
    await userEvent.type(screen.getByLabelText('Description'), 'Coast week')
    await userEvent.click(screen.getByRole('button', { name: 'Save template' }))
    expect(await screen.findByText('Template saved.')).toBeInTheDocument()
    expect(apiFetch).toHaveBeenCalledWith('/trips/trip-1/templates', {
      method: 'POST',
      body: JSON.stringify({ title: 'Portugal', description: 'Coast week' }),
    })
    expect(screen.getByRole('link', { name: 'My templates' })).toHaveAttribute('href', '/templates')
    expect(screen.getByRole('heading', { name: 'Save as template' })).toHaveFocus()
  })

  it('has moved focus to the confirmation by the time it shows, not in a later task', async () => {
    apiFetch.mockResolvedValue(SAVED)
    await renderSheet()
    // Observed the moment the confirmation enters the DOM (a microtask after React's commit), before any scheduled effect could run.
    let focusedWhenShown: Element | null = null
    const seen = new Promise<void>((resolve) => {
      const observer = new MutationObserver(() => {
        if (!screen.queryByText('Template saved.')) return
        focusedWhenShown = document.activeElement
        observer.disconnect()
        resolve()
      })
      observer.observe(document.body, { childList: true, subtree: true })
    })
    await userEvent.click(screen.getByRole('button', { name: 'Save template' }))
    await seen
    expect(focusedWhenShown).toBe(screen.getByRole('heading', { name: 'Save as template' }))
  })

  it('sends a null description when it is empty', async () => {
    apiFetch.mockResolvedValue(SAVED)
    await renderSheet()
    await userEvent.click(screen.getByRole('button', { name: 'Save template' }))
    await screen.findByText('Template saved.')
    expect(JSON.parse(apiFetch.mock.calls[0][1].body)).toEqual({ title: 'Portugal', description: null })
  })

  it('shows the template limit error and keeps the form', async () => {
    apiFetch.mockRejectedValue(new ApiError(409, { code: 'template_limit_reached', message: 'x' }))
    await renderSheet()
    await userEvent.click(screen.getByRole('button', { name: 'Save template' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('You have reached the template limit. Delete one to save another.')
    expect(screen.getByRole('button', { name: 'Save template' })).toBeEnabled()
  })

  it('disables Save offline and explains why', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    act(() => void window.dispatchEvent(new Event('offline')))
    await renderSheet()
    const save = screen.getByRole('button', { name: 'Save template' })
    expect(save).toBeDisabled()
    expect(save).toHaveAccessibleDescription('You are offline. Connect to the internet to copy or save a plan.')
    expect(screen.getByText('You are offline. Connect to the internet to copy or save a plan.')).toBeInTheDocument()
  })

  it('saves a shared trip through its token and says the notes are left out', async () => {
    apiFetch.mockResolvedValue(SAVED)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    await renderWithI18n(
      <QueryClientProvider client={client}>
        <SaveTemplateSheet token="tok/1" tripTitle="Portugal" onClose={() => {}} />
      </QueryClientProvider>,
    )
    expect(screen.getByText('Copies the plan without notes.')).toBeInTheDocument()
    expect(screen.queryByText('Copies the plan, not bookings, expenses, photos or private notes.')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Save template' }))
    expect(await screen.findByText('Template saved.')).toBeInTheDocument()
    expect(apiFetch).toHaveBeenCalledWith('/shared/tok%2F1/templates', {
      method: 'POST',
      body: JSON.stringify({ title: 'Portugal', description: null }),
    })
  })

  it('shows German texts', async () => {
    await renderSheet('de')
    expect(screen.getByRole('dialog', { name: 'Als Vorlage speichern' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Vorlage speichern' })).toBeInTheDocument()
  })
})
