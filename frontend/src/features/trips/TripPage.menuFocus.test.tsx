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

function renderPage(desktop: boolean) {
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: desktop && q.includes('min-width'), addEventListener: () => {}, removeEventListener: () => {} }))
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
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TripPage tripId={T} />
    </QueryClientProvider>,
  )
}

const more = async () => {
  await waitFor(() => expect(document.querySelector('.trip-overflow__trigger')).not.toBeNull())
  return document.querySelector<HTMLElement>('.trip-overflow__trigger')!
}

async function openFromMenu(item: string) {
  await userEvent.click(await more())
  await userEvent.click(await screen.findByRole('menuitem', { name: item }))
}

async function expectMoreFocused() {
  const button = await more()
  await waitFor(() => expect(button).toHaveFocus())
}

const MODES = [
  ['phone', false],
  ['desktop', true],
] as const

describe.each(MODES)('TripPage menu focus on %s', (_name, desktop) => {
  it('returns focus to More after Escape on Quick setup', async () => {
    await seedTrip('owner')
    renderPage(desktop)
    await openFromMenu('Quick setup')
    await screen.findByRole('dialog', { name: 'Quick setup' }, { timeout: LAZY_CHUNK_TIMEOUT })
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Quick setup' })).not.toBeInTheDocument())
    await expectMoreFocused()
  })

  it('returns focus to More after closing Import a plan and focuses the sheet when it opens', async () => {
    await seedTrip('owner')
    renderPage(desktop)
    await openFromMenu('Import a plan')
    const sheet = await screen.findByRole('region', { name: 'Import a plan' }, { timeout: LAZY_CHUNK_TIMEOUT })
    await waitFor(() => expect(sheet).toContainElement(document.activeElement as HTMLElement))
    await userEvent.click(screen.getByRole('button', { name: 'Close import' }))
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Import a plan' })).not.toBeInTheDocument())
    await expectMoreFocused()
  })
})

describe.each(MODES)('TripPage Import a plan Escape on %s', (_name, desktop) => {
  it('closes right after opening and returns focus to More', async () => {
    await seedTrip('owner')
    renderPage(desktop)
    await openFromMenu('Import a plan')
    const sheet = await screen.findByRole('region', { name: 'Import a plan' }, { timeout: LAZY_CHUNK_TIMEOUT })
    await waitFor(() => expect(sheet).toContainElement(document.activeElement as HTMLElement))
    expect(document.activeElement).not.toBeInstanceOf(HTMLTextAreaElement)
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Import a plan' })).not.toBeInTheDocument())
    await expectMoreFocused()
  })

  it('keeps the sheet open when Escape is pressed inside the text field', async () => {
    await seedTrip('owner')
    renderPage(desktop)
    await openFromMenu('Import a plan')
    await screen.findByRole('region', { name: 'Import a plan' }, { timeout: LAZY_CHUNK_TIMEOUT })
    const field = await screen.findByRole('textbox')
    await userEvent.type(field, 'Day 1 Lisbon{Escape}')
    expect(screen.getByRole('region', { name: 'Import a plan' })).toBeInTheDocument()
    expect(field).toHaveValue('Day 1 Lisbon')
  })

  it('does not move focus to More when the chat closes the sheet', async () => {
    await seedTrip('owner')
    renderPage(desktop)
    await openFromMenu('Import a plan')
    await screen.findByRole('region', { name: 'Import a plan' }, { timeout: LAZY_CHUNK_TIMEOUT })
    await userEvent.click(screen.getByRole('button', { name: 'Ask the assistant' }))
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Import a plan' })).not.toBeInTheDocument())
    expect(await more()).not.toHaveFocus()
  })
})

describe('TripPage menu focus on the phone', () => {
  it('returns focus to More after Escape on Edit trip', async () => {
    await seedTrip('owner')
    renderPage(false)
    await openFromMenu('Edit trip')
    await screen.findByRole('dialog', { name: 'Edit trip' }, { timeout: LAZY_CHUNK_TIMEOUT })
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit trip' })).not.toBeInTheDocument())
    await expectMoreFocused()
  })

  it('returns focus to More after cancelling Delete trip', async () => {
    await seedTrip('owner')
    renderPage(false)
    await openFromMenu('Delete trip')
    await screen.findByRole('alertdialog', { name: 'Delete this trip?' })
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    await expectMoreFocused()
  })
})

describe('TripPage page buttons on desktop', () => {
  it('keeps focus on Edit trip after closing it and on Delete trip after cancelling', async () => {
    await seedTrip('owner')
    renderPage(true)
    const edit = await screen.findByRole('button', { name: 'Edit trip' })
    await userEvent.click(edit)
    await screen.findByRole('dialog', { name: 'Edit trip' }, { timeout: LAZY_CHUNK_TIMEOUT })
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(edit).toHaveFocus())
    const del = screen.getByRole('button', { name: 'Delete trip' })
    await userEvent.click(del)
    await screen.findByRole('alertdialog', { name: 'Delete this trip?' })
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(del).toHaveFocus())
  })
})
