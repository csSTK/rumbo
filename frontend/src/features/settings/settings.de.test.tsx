import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { AiSettingsPage } from './ai/AiSettingsPage'
import { SettingsPage } from './SettingsPage'

afterEach(() => vi.unstubAllGlobals())

describe('AiSettingsPage (de)', () => {
  it('translates the page, provider cards and usage', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        Promise.resolve(
          url === '/api/ai-settings/usage'
            ? Response.json({
                days: 30,
                by_feature: [{ feature: 'draft', calls: 1200, input_tokens: 1, output_tokens: 2, cache_read_tokens: 0, web_searches: 7 }],
                totals: { calls: 1200, input_tokens: 1, output_tokens: 2, cache_read_tokens: 0, web_searches: 7 },
              })
            : Response.json({
                active_provider: null,
                providers: [
                  { provider: 'anthropic', status: 'not_set', hint: null, base_url: null, model: null, default_model: null },
                ],
              }),
        ),
      ),
    )
    const root = createRootRoute()
    const page = createRoute({ getParentRoute: () => root, path: '/settings/ai', component: AiSettingsPage })
    const settings = createRoute({ getParentRoute: () => root, path: '/settings', component: () => null })
    const router = createRouter({
      routeTree: root.addChildren([page, settings]),
      history: createMemoryHistory({ initialEntries: ['/settings/ai'] }),
    })
    await renderWithI18n(
      <QueryClientProvider client={new QueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
      { language: 'de' },
    )
    expect(await screen.findByRole('heading', { level: 1, name: 'KI-Einstellungen' })).toBeInTheDocument()
    expect(await screen.findByText('Nicht gesetzt')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Speichern und prüfen' })).toBeInTheDocument()
    expect(await screen.findByText('Reiseentwürfe')).toBeInTheDocument()
    expect(screen.getAllByText('1.200').length).toBeGreaterThan(0)
    expect(screen.getByRole('columnheader', { name: 'Websuchen' })).toBeInTheDocument()
    expect(screen.getAllByText('7')).toHaveLength(2)
    expect(screen.getByRole('link', { name: 'Zurück' })).toHaveAttribute('href', '/settings')
  })
})

describe('SettingsPage (de)', () => {
  it('shows the home country picker with German country names and hint', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          Response.json({
            id: 'u1',
            email: 'ada@example.com',
            display_name: 'Ada',
            home_currency: 'EUR',
            home_country: 'DE',
            locale: 'de',
            theme: 'system',
          }),
        ),
      ),
    )
    const root = createRootRoute()
    const page = createRoute({ getParentRoute: () => root, path: '/', component: SettingsPage })
    const router = createRouter({ routeTree: root.addChildren([page]), history: createMemoryHistory({ initialEntries: ['/'] }) })
    await renderWithI18n(
      <QueryClientProvider client={new QueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
      { language: 'de' },
    )
    const select = await screen.findByLabelText('Heimatland')
    expect(select).toHaveValue('DE')
    expect(screen.getByRole('option', { name: 'Deutschland' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Österreich' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Nicht festgelegt' })).toBeInTheDocument()
    expect(screen.getByText(/nur für Preisvergleiche.*privat/i)).toBeInTheDocument()
  })
})
