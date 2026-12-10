import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../shared/api/apiFetch'
import { db } from '../../shared/offline/db'
import { USER_KEY } from '../../shared/offline/userKey'
import { renderWithI18n } from '../../test/renderWithI18n'
import { TemplatesPage } from './TemplatesPage'

const apiFetch = vi.hoisted(() => vi.fn())
const navigate = vi.hoisted(() => vi.fn())
const syncNow = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../../shared/api/apiFetch', async (orig) => ({ ...(await orig<object>()), apiFetch }))
vi.mock('../../shared/offline/instance', () => ({ syncEngine: { syncNow } }))
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigate,
  Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}))

const T1 = {
  id: 'tpl-1',
  title: 'Portugal coast',
  description: 'Ten relaxed days',
  travel_style: 'road_trip',
  day_count: 10,
  stay_names: ['Lisboa', 'Porto'],
  preview_points: [
    [-9.1, 38.7],
    [-8.6, 41.1],
  ],
  created_at: '2026-11-01T10:00:00Z',
  updated_at: '2026-11-01T10:00:00Z',
}
const T2 = { ...T1, id: 'tpl-2', title: 'Rome weekend', description: null, travel_style: 'city_trip', day_count: 1, stay_names: [], preview_points: [] }

beforeEach(() => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === '/templates') return [T1, T2]
    throw new Error(`unexpected ${path}`)
  })
})

afterEach(async () => {
  vi.restoreAllMocks()
  apiFetch.mockReset()
  navigate.mockReset()
  syncNow.mockClear()
  await db.meta.clear()
})

async function renderPage(language: 'en' | 'de' = 'en') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await renderWithI18n(
    <QueryClientProvider client={client}>
      <TemplatesPage />
    </QueryClientProvider>,
    { language },
  )
}

async function card(title: string) {
  return within((await screen.findByRole('heading', { name: title })).closest('li')!)
}

function setOnline(online: boolean) {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online)
  act(() => void window.dispatchEvent(new Event(online ? 'online' : 'offline')))
}

describe('TemplatesPage', () => {
  it('lists templates with description, style, day count, stays and a route preview', async () => {
    await renderPage()
    expect(screen.getByRole('heading', { level: 1, name: 'My templates' })).toBeInTheDocument()
    const c = await card('Portugal coast')
    await c.findByText('Ten relaxed days')
    expect(c.getByText('Road trip')).toBeInTheDocument()
    expect(c.getByText('10 days')).toBeInTheDocument()
    expect(c.getByText('Lisboa, Porto')).toBeInTheDocument()
    expect(document.querySelectorAll('li .route-preview polyline')).toHaveLength(1)
    expect((await card('Rome weekend')).getByText('1 day')).toBeInTheDocument()
  })

  it('shows the empty state without templates', async () => {
    apiFetch.mockResolvedValue([])
    await renderPage()
    expect(await screen.findByText(/No templates yet/)).toBeInTheDocument()
  })

  it('shows an error when the list cannot be loaded', async () => {
    apiFetch.mockRejectedValue(new ApiError(500, { code: 'template_failed', message: 'Server broke' }))
    await renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent('Server broke')
  })

  it('renames a template through the API and updates the list', async () => {
    await renderPage()
    const c = await card('Portugal coast')
    await userEvent.click(await c.findByRole('button', { name: 'Rename' }))
    const input = c.getByLabelText('Template name')
    await userEvent.clear(input)
    await userEvent.type(input, 'Algarve')
    apiFetch.mockResolvedValueOnce({ ...T1, title: 'Algarve' })
    await userEvent.click(c.getByRole('button', { name: 'Save' }))
    await screen.findByRole('heading', { name: 'Algarve' })
    expect(apiFetch).toHaveBeenCalledWith('/templates/tpl-1', { method: 'PATCH', body: JSON.stringify({ title: 'Algarve' }) })
    expect(screen.queryByRole('heading', { name: 'Portugal coast' })).not.toBeInTheDocument()
  })

  it('edits and clears the description', async () => {
    await renderPage()
    const c = await card('Portugal coast')
    await userEvent.click(await c.findByRole('button', { name: 'Edit description' }))
    const input = c.getByLabelText('Description')
    expect(input).toHaveValue('Ten relaxed days')
    await userEvent.clear(input)
    apiFetch.mockResolvedValueOnce({ ...T1, description: null })
    await userEvent.click(c.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(c.queryByText('Ten relaxed days')).not.toBeInTheDocument())
    expect(apiFetch).toHaveBeenCalledWith('/templates/tpl-1', { method: 'PATCH', body: JSON.stringify({ description: null }) })
  })

  it('shows the length limit and refuses an empty name', async () => {
    await renderPage()
    const c = await card('Portugal coast')
    await userEvent.click(await c.findByRole('button', { name: 'Rename' }))
    expect(c.getByText('14 / 200')).toBeInTheDocument()
    await userEvent.clear(c.getByLabelText('Template name'))
    expect(c.getByRole('button', { name: 'Save' })).toBeDisabled()
  })

  it('shows an error when saving fails and keeps the editor open', async () => {
    await renderPage()
    const c = await card('Portugal coast')
    await userEvent.click(await c.findByRole('button', { name: 'Rename' }))
    apiFetch.mockRejectedValueOnce(new ApiError(422, { code: 'template_invalid', message: 'Name too long' }))
    await userEvent.click(c.getByRole('button', { name: 'Save' }))
    expect(await c.findByRole('alert')).toHaveTextContent('Name too long')
    expect(c.getByLabelText('Template name')).toBeInTheDocument()
  })

  it('deletes only after a confirm and removes the template from the list', async () => {
    await renderPage()
    const c = await card('Portugal coast')
    await userEvent.click(await c.findByRole('button', { name: 'Delete' }))
    expect(apiFetch).not.toHaveBeenCalledWith('/templates/tpl-1', expect.anything())
    expect(c.getByText(/Delete this template\?/)).toBeInTheDocument()
    apiFetch.mockResolvedValueOnce(undefined)
    await userEvent.click(c.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Portugal coast' })).not.toBeInTheDocument())
    expect(apiFetch).toHaveBeenCalledWith('/templates/tpl-1', { method: 'DELETE' })
    expect(screen.getByRole('heading', { name: 'Rome weekend' })).toBeInTheDocument()
  })

  it('keeps the template when the delete confirm is cancelled', async () => {
    await renderPage()
    const c = await card('Portugal coast')
    await userEvent.click(await c.findByRole('button', { name: 'Delete' }))
    await userEvent.click(c.getByRole('button', { name: 'Cancel' }))
    expect(c.queryByText(/Delete this template\?/)).not.toBeInTheDocument()
    expect(apiFetch).not.toHaveBeenCalledWith('/templates/tpl-1', expect.anything())
  })

  it('names each action button after its template for assistive technology', async () => {
    await renderPage()
    const c = await card('Rome weekend')
    for (const name of ['Use template', 'Rename', 'Edit description', 'Delete']) {
      expect(c.getByRole('button', { name })).toHaveAccessibleDescription('Rome weekend')
    }
  })

  it('moves focus into the delete confirm and back to Delete on cancel', async () => {
    await renderPage()
    const c = await card('Portugal coast')
    await userEvent.click(await c.findByRole('button', { name: 'Delete' }))
    expect(c.getByRole('group', { name: /Delete this template\?/ })).toBeInTheDocument()
    expect(c.getByRole('button', { name: 'Cancel' })).toHaveFocus()
    await userEvent.click(c.getByRole('button', { name: 'Cancel' }))
    expect(c.getByRole('button', { name: 'Delete' })).toHaveFocus()
  })

  it('returns focus to Rename after saving and to Edit description after cancelling', async () => {
    await renderPage()
    const c = await card('Portugal coast')
    await userEvent.click(await c.findByRole('button', { name: 'Rename' }))
    apiFetch.mockResolvedValueOnce({ ...T1, title: 'Algarve' })
    await userEvent.click(c.getByRole('button', { name: 'Save' }))
    const renamed = await card('Algarve')
    await waitFor(() => expect(renamed.getByRole('button', { name: 'Rename' })).toHaveFocus())
    await userEvent.click(renamed.getByRole('button', { name: 'Edit description' }))
    await userEvent.click(renamed.getByRole('button', { name: 'Cancel' }))
    expect(renamed.getByRole('button', { name: 'Edit description' })).toHaveFocus()
  })

  it('shows a visible loading text until the list arrives', async () => {
    apiFetch.mockReturnValue(new Promise(() => {}))
    await renderPage()
    expect(screen.getByRole('status')).toHaveTextContent('Loading…')
  })

  it('shows an error when deleting fails', async () => {
    await renderPage()
    const c = await card('Portugal coast')
    await userEvent.click(await c.findByRole('button', { name: 'Delete' }))
    apiFetch.mockRejectedValueOnce(new ApiError(500, { code: 'template_failed', message: 'Could not delete' }))
    await userEvent.click(c.getByRole('button', { name: 'Delete' }))
    expect(await c.findByRole('alert')).toHaveTextContent('Could not delete')
    expect(screen.getByRole('heading', { name: 'Portugal coast' })).toBeInTheDocument()
  })

  it('starts a trip from a template through the sheet and opens the new trip', async () => {
    await renderPage()
    await userEvent.click(await (await card('Portugal coast')).findByRole('button', { name: 'Use template' }))
    const dialog = screen.getByRole('dialog', { name: 'Start a trip from this template' })
    expect(within(dialog).getByLabelText('Trip title')).toHaveValue('Portugal coast')
    apiFetch.mockResolvedValueOnce({ id: 'new-trip', title: 'Portugal coast' })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create trip' }))
    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith({ to: '/trips/$tripId', params: { tripId: 'new-trip' }, search: { overview: true } }),
    )
    expect(apiFetch).toHaveBeenCalledWith('/templates/tpl-1/trips', {
      method: 'POST',
      body: JSON.stringify({ title: 'Portugal coast', start_date: null }),
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('shows the cached list offline with the actions disabled and the explanation', async () => {
    await db.setMeta(USER_KEY, 'u1')
    await db.setMeta('templates:u1', [T1])
    apiFetch.mockRejectedValue(new TypeError('Failed to fetch'))
    setOnline(false)
    await renderPage()
    const c = await card('Portugal coast')
    await c.findByText('Ten relaxed days')
    expect(screen.getByRole('status')).toHaveTextContent(/You are offline\. Your saved list is shown/)
    for (const name of ['Use template', 'Rename', 'Edit description', 'Delete']) {
      expect(c.getByRole('button', { name })).toBeDisabled()
    }
  })

  it('renders in German', async () => {
    await renderPage('de')
    expect(screen.getByRole('heading', { level: 1, name: 'Meine Vorlagen' })).toBeInTheDocument()
    expect(await (await card('Portugal coast')).findByText('10 Tage')).toBeInTheDocument()
    expect((await card('Portugal coast')).getByRole('button', { name: 'Vorlage verwenden' })).toBeInTheDocument()
  })
})
