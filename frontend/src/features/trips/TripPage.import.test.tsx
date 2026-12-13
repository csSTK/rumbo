import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LAZY_CHUNK_TIMEOUT } from '../../test/waits'
import { TripPage } from './TripPage'
import { seedTrip, T } from './quickSetupTestSeed'

vi.mock('maplibre-gl', async () => (await import('../../test/maplibre-mock')).maplibreMock)
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string }) => <a href={to} {...rest}>{children}</a>,
  useNavigate: () => vi.fn(),
}))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function renderPage(props: { importPlan?: boolean; onSetupSeen?: () => void } = {}) {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) =>
      Promise.resolve(
        url === '/api/ai-settings'
          ? Response.json({ active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid', hint: null, base_url: null, model: null }] })
          : url.endsWith('/planner-runs')
            ? Response.json([])
            : Response.json({ code: 'nf', message: 'no' }, { status: 404 }),
      ),
    ),
  )
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <TripPage tripId={T} {...props} />
    </QueryClientProvider>,
  )
}

const importSheet = () => screen.findByRole('region', { name: 'Import a plan' }, { timeout: LAZY_CHUNK_TIMEOUT })

describe('TripPage Import a plan', () => {
  it('opens the import sheet from the overflow menu for an editor', async () => {
    await seedTrip('owner')
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'More' }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Import a plan' }))
    await importSheet()
  })

  it('opens it right after Where to? created the trip and reports the request once', async () => {
    await seedTrip('owner', { planned: false })
    const seen = vi.fn()
    renderPage({ importPlan: true, onSetupSeen: seen })
    await importSheet()
    expect(seen).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog', { name: 'Quick setup' })).not.toBeInTheDocument()
  })

  it('hides the draft button while the import sheet is open', async () => {
    await seedTrip('owner')
    renderPage({ importPlan: true })
    await importSheet()
    expect(screen.queryByRole('button', { name: 'Draft an itinerary' })).not.toBeInTheDocument()
  })

  it('closes the import sheet when the chat opens', async () => {
    await seedTrip('owner')
    renderPage({ importPlan: true })
    await importSheet()
    await userEvent.click(await screen.findByRole('button', { name: 'Ask the assistant' }))
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Import a plan' })).not.toBeInTheDocument())
  })

  it('hides the menu item from viewers', async () => {
    await seedTrip('viewer')
    renderPage()
    await screen.findByText('View only')
    await userEvent.click(await screen.findByRole('button', { name: 'More' }))
    expect(screen.queryByRole('menuitem', { name: 'Import a plan' })).not.toBeInTheDocument()
  })
})
